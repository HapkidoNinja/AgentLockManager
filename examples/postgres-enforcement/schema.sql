-- PROTOTYPE of PostgreSQL enforcement (docs/guarantees.md). Not a product: see README.md in this folder.
--
-- Install as a superuser into an empty database, once. Every refusal is an exception with SQLSTATE ALM01 and the message
-- 'ALM <reason>', so the caller's transaction is rolled back with it.
--
-- Rules for every SECURITY DEFINER function here: a fixed search_path with pg_temp last, and every name of ours qualified,
-- so an agent cannot put its own table or function in the way.

CREATE ROLE alm_owner NOLOGIN;
-- To see who holds a lock and since when, and to end that session. It cannot end a superuser's session.
GRANT pg_signal_backend, pg_read_all_stats TO alm_owner;
CREATE ROLE alm_operator NOLOGIN;

CREATE SCHEMA alm;
CREATE EXTENSION pgcrypto SCHEMA alm;

-- One row. The limits are the operator's to change, never an agent's.
CREATE TABLE alm.config (
  one             boolean PRIMARY KEY DEFAULT true CHECK (one),
  workspace       text NOT NULL,
  resource        text NOT NULL,
  max_grant_life  interval NOT NULL DEFAULT '5 minutes',
  -- S: the largest difference between ALM's clock and this one.
  skew            interval NOT NULL DEFAULT '5 seconds',
  -- M: the longest the operator process may leave the time mark without advancing it.
  max_mark_age    interval NOT NULL DEFAULT '2 seconds',
  -- L: the longest a protected transaction may stay open.
  max_transaction interval NOT NULL DEFAULT '60 seconds',
  -- The defaults are what was tested. A limit on the weaker side of one needs a reason here, which check_setup() and the
  -- operator process then report for as long as it stands. The stricter side needs none.
  weaker_because  text CHECK (weaker_because ~ '\S'),
  CONSTRAINT limits_make_sense CHECK (skew >= '0' AND max_mark_age > '0' AND max_transaction >= '0' AND max_grant_life > skew + max_mark_age),
  CONSTRAINT weaker_needs_a_reason CHECK (weaker_because IS NOT NULL
    OR (max_grant_life <= '5 minutes' AND skew >= '5 seconds' AND max_mark_age <= '2 seconds' AND max_transaction <= '60 seconds'))
);

-- One row: what the resource knows about time, and about which database it is.
CREATE TABLE alm.state (
  one       boolean PRIMARY KEY DEFAULT true CHECK (one),
  time_mark timestamptz NOT NULL,
  -- System identifier and WAL timeline: another one means a promotion or a restore.
  lineage   text NOT NULL,
  -- When this server process started: another one means a restart, which any restore needs.
  started   timestamptz NOT NULL
);

-- One row: a random name for the time since the resource was last opened. A grant must carry the current one. It has a table
-- of its own because every protected transaction locks it until it ends, which must not hold up the time mark.
CREATE TABLE alm.current_epoch (one boolean PRIMARY KEY DEFAULT true CHECK (one), epoch text NOT NULL);

-- `session` and `session_start` are the database session that started last under this name. Only that one may tick.
CREATE TABLE alm.operators (id text PRIMARY KEY, time_mark timestamptz NOT NULL, seq bigint NOT NULL, session int, session_start timestamptz,
  reopened boolean NOT NULL DEFAULT false); -- a person has decided, so the next start need not remember the same ticks
CREATE TABLE alm.signing_keys (kid text PRIMARY KEY, secret bytea NOT NULL CHECK (octet_length(secret) >= 32));
CREATE TABLE alm.agents (role_name name PRIMARY KEY, agent_id text NOT NULL);
-- The mark of each key, the newest time of issue seen for it, and the transaction that entered last, with its grant's expiry and
-- what its grant says about the approval.
CREATE TABLE alm.marks (key text PRIMARY KEY, generation bigint NOT NULL DEFAULT 0, issued timestamptz NOT NULL DEFAULT '-infinity', entered_by xid8, expires timestamptz,
  needs_approval boolean NOT NULL DEFAULT false, grant_approval text, grant_release text);
-- `release_column` and the lists are for a key that needs approval: what an agent may change in a row, and fill in in a new one.
CREATE TABLE alm.protected (relid oid PRIMARY KEY, key text NOT NULL REFERENCES alm.marks,
  release_column name, may_change name[] NOT NULL DEFAULT '{}', may_fill name[] NOT NULL DEFAULT '{}');
-- What ALM said last about each key that needs approval. ALM makes every version, and this database none: alm.apply takes a state
-- only if its version is higher. No `release`: nothing may be written. `open_freezes` has the versions of the freezes that are open in
-- ALM. `remade`: the row was lost and made again, so the version is known and what it said is not. The version has nothing to do with
-- the generation (who owns the work) or the epoch (recovery).
CREATE TABLE alm.approvals (key text PRIMARY KEY REFERENCES alm.marks, version bigint NOT NULL DEFAULT 0, release text, open_freezes bigint[] NOT NULL DEFAULT '{}',
  remade boolean NOT NULL DEFAULT false);
-- The highest version that ALM told for each key, which outlives its row in alm.approvals. Not in alm.marks: a running deployment holds
-- its mark until it ends, and whoever stores a version holds the approval, which that deployment may be waiting for. And without a
-- foreign key to alm.marks: its check would lock the mark too, and alm.holder could then not find the deployment any more.
CREATE TABLE alm.approval_seen (key text PRIMARY KEY, version bigint NOT NULL);
-- Every freeze that was made here. `request` is its name, for people. `id` is for ALM: it is the nonce when the freeze is recorded
-- there, so that it is recorded once, and a name that is used again is another freeze. `began` is the version that this database had.
--   `finished`  null: it is pending, and the key is closed until it is finished.
--   `version`   the number that ALM gave to it. Null: none has been noted yet.
--   `ended`     when it was first found to be over. It stays, also when the row in alm.approvals is lost later.
-- There is no foreign key, because its check would lock a row that others hold, and a freeze must be able to say that it is coming
-- without waiting. `at` is the later of the clock and the time mark, so it can be compared with alm.trusted_now().
CREATE TABLE alm.freezes (key text, request text, reason text NOT NULL CHECK (reason ~ '\S'), id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), began bigint NOT NULL,
  at timestamptz NOT NULL, finished timestamptz, version bigint, ended timestamptz, PRIMARY KEY (key, request), UNIQUE (key, version));
CREATE TABLE alm.ended_sessions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(), pid int NOT NULL, role_name name NOT NULL,
  age interval NOT NULL, max_age interval NOT NULL, ended_by text NOT NULL, reason text NOT NULL
);

CREATE FUNCTION alm.refuse(reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION USING ERRCODE = 'ALM01', MESSAGE = 'ALM ' || reason; END $$;

-- The resource's clock, in one place. The tests replace this function to control time, and nothing else.
CREATE FUNCTION alm.clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$;

-- From the current WAL position, because the control file still names the old timeline just after a promotion.
CREATE FUNCTION alm.lineage() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT (SELECT system_identifier FROM pg_control_system()) || '/' || left(pg_walfile_name(pg_current_wal_lsn()), 8) $$;

CREATE FUNCTION alm.session_start() RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT backend_start FROM pg_stat_activity WHERE pid = pg_backend_pid() $$;

-- Why the limits are weaker than what was tested, or null when they are not.
CREATE FUNCTION alm.weakened() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT format('limits are weaker than tested: grant life %s, skew %s, mark age %s, transaction %s. Reason given: %s', max_grant_life, skew, max_mark_age, max_transaction, weaker_because)
  FROM alm.config WHERE max_grant_life > '5 minutes' OR skew < '5 seconds' OR max_mark_age > '2 seconds' OR max_transaction > '60 seconds' $$;

-- The resource's idea of now, or a refusal when it has none it can trust.
CREATE FUNCTION alm.trusted_now() RETURNS timestamptz LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s alm.state; c alm.config; t timestamptz;
BEGIN
  -- A stricter level reads the time mark as it was when the transaction began.
  IF current_setting('transaction_isolation') <> 'read committed' THEN PERFORM alm.refuse('isolation_not_allowed'); END IF;
  SELECT * INTO s FROM alm.state;
  SELECT * INTO c FROM alm.config;
  t := alm.clock();
  IF s.lineage <> alm.lineage() OR s.started <> pg_postmaster_start_time() THEN PERFORM alm.refuse('instance_changed'); END IF;
  -- An operator process that died has no session, whatever the clock says. One that hangs still has, and only the clock shows it.
  PERFORM pg_stat_clear_snapshot(); -- or a transaction would go on seeing the sessions it saw first
  IF NOT EXISTS (SELECT FROM alm.operators o JOIN pg_stat_activity a ON a.pid = o.session AND a.backend_start = o.session_start) THEN PERFORM alm.refuse('operator_absent'); END IF;
  IF t < s.time_mark - c.skew THEN PERFORM alm.refuse('clock_untrusted'); END IF;
  IF t > s.time_mark + c.max_mark_age THEN PERFORM alm.refuse('time_mark_stale'); END IF;
  RETURN greatest(t, s.time_mark);
END $$;

-- True once a grant may have expired by ALM's clock. The real time is at most `now` + max_mark_age (the mark may be that old,
-- and the clock may have stepped back since), and ALM's clock at most `skew` ahead of that. So this errs early, never late.
CREATE FUNCTION alm.may_have_expired(now timestamptz, issued timestamptz, expires timestamptz) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT greatest(now + c.max_mark_age + c.skew, issued) >= expires FROM alm.config c $$;

-- Checks everything a grant says about itself: 'alm1.<key id>.<payload, hex>.<HMAC-SHA256 over what precedes it, hex>'.
-- The signature is checked before anything in the payload is read.
CREATE FUNCTION alm.verify(token text) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE p text[]; k bytea; blind bytea; g jsonb; c alm.config;
BEGIN
  IF token IS NULL OR length(token) > 4096 OR token !~ '^alm1\.[A-Za-z0-9_-]{1,64}\.([0-9a-f]{2})+\.[0-9a-f]{64}$' THEN PERFORM alm.refuse('malformed_grant'); END IF;
  p := string_to_array(token, '.');
  SELECT secret INTO k FROM alm.signing_keys WHERE kid = p[2];
  IF k IS NULL THEN PERFORM alm.refuse('unknown_key_id'); END IF;
  -- Compared under a random key, so the time it takes says nothing about how much of the signature was right.
  blind := alm.gen_random_bytes(32);
  IF alm.hmac(decode(p[4], 'hex'), blind, 'sha256') <> alm.hmac(alm.hmac(convert_to(p[1] || '.' || p[2] || '.' || p[3], 'UTF8'), k, 'sha256'), blind, 'sha256') THEN
    PERFORM alm.refuse('bad_signature');
  END IF;
  g := convert_from(decode(p[3], 'hex'), 'UTF8')::jsonb;
  IF NOT (g ?& ARRAY['workspace', 'resource', 'key', 'agent', 'generation', 'issued', 'expires', 'epoch']) THEN PERFORM alm.refuse('malformed_grant'); END IF;
  SELECT * INTO c FROM alm.config;
  IF g->>'workspace' <> c.workspace THEN PERFORM alm.refuse('wrong_workspace'); END IF;
  IF g->>'resource' <> c.resource THEN PERFORM alm.refuse('wrong_resource'); END IF;
  IF NOT EXISTS (SELECT FROM alm.agents WHERE role_name = session_user AND agent_id = g->>'agent') THEN PERFORM alm.refuse('wrong_agent'); END IF;
  IF NOT EXISTS (SELECT FROM alm.marks WHERE key = g->>'key') THEN PERFORM alm.refuse('unknown_key'); END IF;
  IF (g->>'expires')::timestamptz - (g->>'issued')::timestamptz > c.max_grant_life THEN PERFORM alm.refuse('lifetime_too_long'); END IF;
  RETURN g;
END $$;

-- For the agent to pass on to ALM, which puts it in the grants it signs. It is not a secret, and a wrong one is only useless.
CREATE FUNCTION alm.epoch() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT epoch FROM alm.current_epoch $$;

-- The first step of a protected transaction. Raises the key's mark and holds its row until the transaction ends, so
-- transactions under one key happen one after the other, in generation order. Returns the generation.
CREATE FUNCTION alm.enter(token text) RETURNS bigint LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE g jsonb := alm.verify(token); gen bigint := (g->>'generation')::bigint; iat timestamptz := (g->>'issued')::timestamptz; exp timestamptz := (g->>'expires')::timestamptz; me xid8 := pg_current_xact_id(); newest timestamptz; writer xid; t timestamptz; current text;
BEGIN
  PERFORM alm.trusted_now(); -- refuse before waiting for a lock
  UPDATE alm.marks SET generation = gen, issued = greatest(issued, iat), entered_by = me,
      grant_approval = g->>'approvalVersion', grant_release = g->>'release', -- for the guard, which never sees the grant
      -- A renewal keeps the later end. A grant for another approval is none: its end may be one that a person's condition has set.
      expires = CASE WHEN entered_by = me AND generation = gen AND grant_approval IS NOT DISTINCT FROM (g->>'approvalVersion') THEN greatest(expires, exp) ELSE exp END
    WHERE key = g->>'key' AND generation <= gen RETURNING issued, xmin INTO newest, writer;
  IF NOT FOUND THEN PERFORM alm.refuse('superseded'); END IF;
  -- In a savepoint the row carries the savepoint's own id, and `evict` could not find the session behind it.
  IF writer <> me::xid THEN PERFORM alm.refuse('savepoint_not_allowed'); END IF;
  -- After the wait for the mark, so whoever was waiting for it when the freeze came does not slip through.
  IF EXISTS (SELECT FROM alm.freezes WHERE key = g->>'key' AND finished IS NULL) THEN PERFORM alm.refuse('freeze_pending'); END IF;
  -- Locked until this transaction ends, so the epoch cannot change between this check and the commit. If the resource is
  -- being opened right now, this waits, and then sees the new epoch.
  SELECT epoch INTO current FROM alm.current_epoch FOR SHARE;
  IF g->>'epoch' <> current THEN PERFORM alm.refuse('issued_before_recovery'); END IF;
  -- Everything about time comes after the waits.
  t := alm.trusted_now();
  IF iat > t + (SELECT skew FROM alm.config) THEN PERFORM alm.refuse('clock_behind_alm'); END IF;
  IF alm.may_have_expired(t, newest, exp) THEN PERFORM alm.refuse('expired'); END IF;
  RETURN gen;
END $$;

-- What a login may do to a table that the lists do not allow, itself or as any role it is a member of. A trigger cannot tell a value
-- that an agent chose from a default, so for new rows PostgreSQL's own column privileges have to say it. Whoever may create a
-- trigger on the table can fill in every column with it.
CREATE FUNCTION alm.too_wide(rel oid, login name) RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH roles AS (SELECT oid FROM pg_roles WHERE pg_has_role(login, oid, 'MEMBER'))
  SELECT format('may insert into column %s, which is not listed', attname) FROM alm.protected JOIN pg_attribute ON attrelid = relid
    WHERE relid = rel AND attnum > 0 AND NOT attisdropped AND attname IS DISTINCT FROM release_column AND attname <> ALL (may_fill)
      AND EXISTS (SELECT FROM roles r WHERE has_column_privilege(r.oid, rel, attnum, 'INSERT'))
  UNION ALL SELECT 'may create triggers' WHERE EXISTS (SELECT FROM roles r WHERE has_table_privilege(r.oid, rel, 'TRIGGER')) $$;

-- The sequences that belong to a table, and those that its defaults name. Not one that is named by a text value, or inside a
-- function or a domain: PostgreSQL records no dependency of the table on those.
CREATE FUNCTION alm.sequences(rel oid) RETURNS SETOF oid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT oid FROM pg_class WHERE relkind = 'S' AND oid IN (
    SELECT objid FROM pg_depend WHERE classid = 'pg_class'::regclass AND refclassid = 'pg_class'::regclass AND refobjid = rel
    UNION SELECT d.refobjid FROM pg_depend d JOIN pg_attrdef a ON d.classid = 'pg_attrdef'::regclass AND d.objid = a.oid WHERE a.adrelid = rel AND d.refclassid = 'pg_class'::regclass) $$;

-- Every agent login that may set one of those sequences, itself or as any role it is a member of. Any of them, and not only the one
-- that writes: a number that one agent sets decides where the row of another one goes. An owner can always give itself the privilege.
-- has_sequence_privilege would say the same, but it fails if PostgreSQL happens to ask it about another relation first.
CREATE FUNCTION alm.may_set(rel oid) RETURNS TABLE (login name, seq oid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT role_name, c.oid FROM alm.sequences(rel) s JOIN pg_class c ON c.oid = s CROSS JOIN alm.agents JOIN pg_roles l ON l.rolname = role_name
    WHERE EXISTS (SELECT FROM pg_roles r WHERE pg_has_role(l.oid, r.oid, 'MEMBER') AND (r.oid = c.relowner OR has_table_privilege(r.oid, c.oid, 'UPDATE'))) $$;

-- Whether a freeze that was made here is over: ALM gave it a number, and has said something newer in which no freeze is open. Worked out
-- at every write, so it does not matter whether the number or the state comes first. Not "in which this number is not open": in ALM a
-- freeze can join an earlier one, and then goes by another number. Without its number a freeze is never over, whatever ALM says.
CREATE FUNCTION alm.is_over(f alm.freezes) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT f.finished IS NOT NULL AND (f.ended IS NOT NULL OR EXISTS (SELECT FROM alm.approvals a WHERE a.key = f.key AND NOT a.remade AND a.version > f.version AND a.open_freezes = '{}')) $$;

-- Runs before every statement that writes to a protected table. It locks the approval after the key's mark and the epoch, which
-- enter has locked, and before the table's rows. alm.freeze, alm.apply and alm.note_freeze lock the approval and never a mark, the
-- epoch or a row of the table, so none of them can deadlock with this.
CREATE FUNCTION alm.guard() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE m alm.marks; a alm.approvals; t timestamptz;
BEGIN
  SELECT * INTO m FROM alm.marks WHERE key = TG_ARGV[0] AND entered_by = pg_current_xact_id();
  IF NOT FOUND THEN PERFORM alm.refuse('no_grant'); END IF;
  IF m.needs_approval THEN
    -- This trigger runs once for a statement and cannot see what is written. guard_release can, so it has to be there.
    IF NOT alm.checks_release(TG_RELID) THEN PERFORM alm.refuse('release_not_checked'); END IF;
    -- Removing the newest row could bring an earlier release back, and there is no written release to compare.
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN PERFORM alm.refuse('removal_not_approved'); END IF;
    IF TG_OP = 'INSERT' AND EXISTS (SELECT FROM alm.too_wide(TG_RELID, session_user)) THEN PERFORM alm.refuse('insert_not_limited'); END IF;
    IF EXISTS (SELECT FROM alm.may_set(TG_RELID)) THEN PERFORM alm.refuse('sequence_not_limited'); END IF;
    IF m.grant_approval IS NULL OR m.grant_release IS NULL THEN PERFORM alm.refuse('approval_missing'); END IF;
    -- Locked until this transaction ends, so a freeze cannot commit between this check and the commit.
    SELECT * INTO a FROM alm.approvals WHERE key = m.key FOR SHARE;
    IF a.open_freezes <> '{}' OR EXISTS (SELECT FROM alm.freezes f WHERE key = m.key AND finished IS NOT NULL AND NOT alm.is_over(f)) THEN PERFORM alm.refuse('approval_frozen'); END IF;
    IF a.release IS NULL THEN PERFORM alm.refuse('not_approved'); END IF;
    IF m.grant_approval <> a.version::text THEN PERFORM alm.refuse('approval_changed'); END IF;
    IF m.grant_release <> a.release THEN PERFORM alm.refuse('wrong_release'); END IF;
  END IF;
  -- Everything about time comes after the waits.
  t := alm.trusted_now();
  IF alm.may_have_expired(t, m.issued, m.expires) THEN PERFORM alm.refuse('expired'); END IF;
  -- Who had entered before a freeze came may finish, but not for longer than the freeze waits. This matters when it was cut short.
  IF m.needs_approval AND EXISTS (SELECT FROM alm.freezes WHERE key = m.key AND finished IS NULL AND at < t - interval '900 ms') THEN PERFORM alm.refuse('freeze_pending'); END IF;
  RETURN NULL;
END $$;

-- Runs for every row written to a table whose key needs approval, after all else has had its say on the row. The guard has
-- checked the grant and locked the approval by then. This compares what is really written: the release, and in a changed row that
-- nothing changed beyond the columns a person listed. Other columns can decide which row is the current one.
CREATE FUNCTION alm.guard_release() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE p alm.protected; written text; before text; after text; changed boolean;
BEGIN
  SELECT * INTO p FROM alm.protected WHERE relid = TG_RELID;
  -- Column by column and not as jsonb, which cannot hold everything that a json column can.
  EXECUTE format('SELECT ($1).%I', p.release_column) INTO written USING NEW;
  IF written IS DISTINCT FROM (SELECT release FROM alm.approvals WHERE key = p.key) THEN PERFORM alm.refuse('wrong_release_written'); END IF;
  IF TG_OP = 'UPDATE' THEN
    SELECT string_agg(format('($1).%I', attname), ', ' ORDER BY attnum), string_agg(format('($2).%I', attname), ', ' ORDER BY attnum) INTO before, after
      FROM pg_attribute WHERE attrelid = TG_RELID AND attnum > 0 AND NOT attisdropped AND attname <> p.release_column AND attname <> ALL (p.may_change);
    IF before IS NOT NULL THEN
      -- As whole records and byte by byte, so it works for every type, and also sees 1.0 become 1.00.
      EXECUTE format('SELECT ROW(%s)::record *<> ROW(%s)::record', before, after) INTO changed USING OLD, NEW;
      IF changed THEN PERFORM alm.refuse('column_not_allowed'); END IF;
    END IF;
  END IF;
  RETURN NULL;
END $$;

-- Whether guard_release runs for a table, and the column it reads is there.
CREATE FUNCTION alm.checks_release(rel oid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = rel AND tgfoid = 'alm.guard_release()'::regprocedure AND tgenabled = 'A')
    AND EXISTS (SELECT FROM alm.protected JOIN pg_attribute ON attrelid = relid AND attname = release_column WHERE relid = rel AND NOT attisdropped) $$;

-- Runs once more at commit. A safeguard for honest clients only: an agent can run it early with SET CONSTRAINTS.
CREATE FUNCTION alm.guard_commit() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF alm.may_have_expired(alm.trusted_now(), NEW.issued, NEW.expires) THEN PERFORM alm.refuse('expired'); END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER alm_guard_commit AFTER UPDATE ON alm.marks DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.entered_by IS DISTINCT FROM OLD.entered_by OR NEW.expires IS DISTINCT FROM OLD.expires) EXECUTE FUNCTION alm.guard_commit();

-- Puts a table under a key. Statement triggers do not fire on the parent when a partition or child is written directly, so
-- those are refused.
CREATE FUNCTION alm.protect(rel regclass, k text) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (SELECT relkind <> 'r' OR relispartition FROM pg_class WHERE oid = rel) OR EXISTS (SELECT FROM pg_inherits WHERE rel IN (inhparent, inhrelid)) THEN
    RAISE EXCEPTION 'only an ordinary table without partitions or children can be protected';
  END IF;
  INSERT INTO alm.marks (key) VALUES (k) ON CONFLICT DO NOTHING;
  INSERT INTO alm.protected VALUES (rel, k);
  EXECUTE format('CREATE TRIGGER alm_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION alm.guard(%L)', rel, k);
  -- ALWAYS: also in a session that acts as a replica.
  EXECUTE format('ALTER TABLE %s ENABLE ALWAYS TRIGGER alm_guard', rel);
END $$;

-- Makes the key of a protected table need approval. `release_column` is where the table says which release a row deploys, and an agent
-- may always write it. `may_change`: the other columns that an agent may change in a row. `may_fill`: those it may fill in in a new
-- row, where its column privileges must allow no more. Never list a column that decides which row is the current one. Until alm.apply
-- has stored an approval from ALM, every write under the key is refused. Every table under the key needs this call. Another call
-- replaces the lists, and changes neither the approval nor a freeze. If the approval row is gone, it makes a new one, with nothing
-- approved. This and alm.waive_approval both lock the row in alm.protected first, and then the mark.
CREATE FUNCTION alm.require_approval(rel regclass, release_column name, may_change name[] DEFAULT '{}', may_fill name[] DEFAULT '{}') RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE k text; c name;
BEGIN
  SELECT key INTO k FROM alm.protected WHERE relid = rel;
  IF NOT FOUND THEN RAISE EXCEPTION 'only a protected table can need approval'; END IF;
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = rel AND attname = $2 AND atttypid = 'text'::regtype) THEN
    RAISE EXCEPTION 'the release must be in a column of type text';
  END IF;
  FOREACH c IN ARRAY $3 || $4 LOOP
    IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = rel AND attname = c AND attnum > 0) THEN RAISE EXCEPTION 'the table has no column %', c; END IF;
  END LOOP;
  UPDATE alm.protected SET (release_column, may_change, may_fill) = ROW ($2, $3, $4) WHERE relid = rel;
  UPDATE alm.marks SET needs_approval = true WHERE key = k;
  -- At the highest version that ALM told, so that older news cannot open the key. alm.apply takes that version once more, with its content.
  INSERT INTO alm.approvals (key, version, remade) SELECT k, coalesce(max(version), 0), count(*) > 0 FROM alm.approval_seen WHERE key = k ON CONFLICT DO NOTHING;
  EXECUTE format('CREATE OR REPLACE TRIGGER alm_release AFTER INSERT OR UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION alm.guard_release()', rel);
  EXECUTE format('ALTER TABLE %s ENABLE ALWAYS TRIGGER alm_release', rel);
END $$;

-- What is wrong with this installation. No rows: nothing found.
CREATE FUNCTION alm.check_setup() RETURNS TABLE (problem text) LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT format('role %s is a superuser', rolname) FROM alm.agents JOIN pg_roles ON rolname = role_name WHERE rolsuper
  UNION ALL SELECT format('role %s can act as the owner of %s', role_name, relid::regclass) FROM alm.agents JOIN pg_roles r ON r.rolname = role_name CROSS JOIN alm.protected JOIN pg_class c ON c.oid = relid
    WHERE NOT r.rolsuper AND pg_has_role(r.oid, c.relowner, 'MEMBER')
  UNION ALL SELECT format('role %s is a member of %s', role_name, p) FROM alm.agents JOIN pg_roles r ON r.rolname = role_name
    CROSS JOIN unnest(ARRAY['alm_owner', 'alm_operator', 'pg_signal_backend', 'pg_write_server_files', 'pg_execute_server_program']) p WHERE NOT r.rolsuper AND pg_has_role(r.oid, p, 'MEMBER')
  UNION ALL SELECT w FROM alm.weakened() w WHERE w IS NOT NULL
  UNION ALL SELECT 'prepared transactions are switched on' WHERE current_setting('max_prepared_transactions')::int > 0
  UNION ALL SELECT format('table %s is not guarded', relid::regclass) FROM alm.protected
    WHERE (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = relid AND t.tgfoid = 'alm.guard()'::regprocedure AND t.tgenabled = 'A') <> 1
  UNION ALL SELECT format('table %s has partitions or children', relid::regclass) FROM alm.protected WHERE EXISTS (SELECT FROM pg_inherits WHERE relid IN (inhparent, inhrelid))
  UNION ALL SELECT format('key %s needs approval, but table %s does not check the release', key, relid::regclass) FROM alm.protected JOIN alm.marks USING (key)
    WHERE needs_approval AND NOT alm.checks_release(relid)
  UNION ALL SELECT format('key %s needs approval, but its row in alm.approvals is gone', key) FROM alm.marks WHERE needs_approval AND key NOT IN (SELECT key FROM alm.approvals)
  UNION ALL SELECT format('key %s has an approval that nothing checks', key) FROM alm.approvals JOIN alm.marks USING (key) WHERE NOT needs_approval
  UNION ALL SELECT format('freeze %s of key %s is not finished, so the key is closed: %s', request, f.key,
      CASE WHEN needs_approval AND a.key IS NOT NULL THEN 'repeat it' ELSE 'call alm.require_approval again, then repeat the freeze' END)
    FROM alm.freezes f LEFT JOIN alm.marks m ON m.key = f.key LEFT JOIN alm.approvals a ON a.key = f.key WHERE f.finished IS NULL
  UNION ALL SELECT format('table %s: role %s %s', relid::regclass, role_name, w) FROM alm.agents JOIN pg_roles r ON r.rolname = role_name
    CROSS JOIN alm.protected JOIN alm.marks USING (key) CROSS JOIN alm.too_wide(relid, role_name) w WHERE needs_approval AND NOT r.rolsuper
  UNION ALL SELECT format('table %s: role %s may set sequence %s, and so the order of the rows', relid::regclass, login, seq::regclass)
    FROM alm.protected JOIN alm.marks USING (key) CROSS JOIN alm.may_set(relid) JOIN pg_roles r ON r.rolname = login WHERE needs_approval AND NOT r.rolsuper
  UNION ALL SELECT format('table %s: sequence %s has %s, so a later row can get a lower number', relid::regclass, seqrelid::regclass, w)
    FROM alm.protected JOIN alm.marks USING (key) CROSS JOIN alm.sequences(relid) s JOIN pg_sequence ON seqrelid = s
      CROSS JOIN LATERAL (VALUES ('CYCLE', seqcycle), ('CACHE ' || seqcache, seqcache > 1)) v (w, bad) WHERE needs_approval AND bad
$$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- The operator process
-- ---------------------------------------------------------------------------------------------------------------------------

-- One opening at a time, and no tick during one. Everything that opens the resource begins with this.
CREATE FUNCTION alm.lock_openings() RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  LOCK TABLE alm.operators IN SHARE ROW EXCLUSIVE MODE $$;

-- Part of every opening, in its transaction. Ends the agent sessions that still have a transaction from the old epoch, and
-- waits until they are gone: when the new epoch can be seen, nothing can commit under the old one any more. A transaction
-- that slips in between makes this time out. Then nothing has changed, and the opening is tried again.
CREATE FUNCTION alm.new_epoch() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '900ms' AS $$
BEGIN
  PERFORM pg_stat_clear_snapshot();
  PERFORM alm.end_session(a.pid, clock_timestamp() - a.xact_start, 'resource_opened_again')
    FROM pg_locks l JOIN pg_stat_activity a USING (pid) JOIN alm.agents g ON g.role_name = a.usename
    WHERE l.locktype = 'relation' AND l.relation = 'alm.current_epoch'::regclass AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND l.mode = 'RowShareLock' AND l.granted;
  -- 256 bits from the operating system's cryptographic source.
  UPDATE alm.current_epoch SET epoch = encode(alm.gen_random_bytes(32), 'hex');
END $$;

-- Called when the operator process connects after its own start or the server's. `last_seq` is the last tick it saw confirmed,
-- which it keeps outside the database: a database that remembers fewer ticks has been put back to an earlier state.
--
-- It always starts a new epoch, so no grant from before is accepted again, whatever was lost and whatever the clock says. The
-- epoch is random and made here, after the recovery: no restored copy holds it, and no earlier grant can name it. ALM renews
-- only for the current owner, so a superseded owner cannot get a grant with the new one, even if the marks were lost.
CREATE FUNCTION alm.operator_start(op text, last_seq bigint) RETURNS bigint LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE n bigint; m timestamptz; decided boolean;
BEGIN
  PERFORM alm.lock_openings();
  SELECT seq, reopened INTO n, decided FROM alm.operators WHERE id = op FOR UPDATE;
  IF n IS NULL OR (n < last_seq AND NOT decided) OR (SELECT lineage FROM alm.state) <> alm.lineage() THEN PERFORM alm.refuse('recovery_required'); END IF;
  UPDATE alm.state SET time_mark = greatest(time_mark, alm.clock()), started = pg_postmaster_start_time() RETURNING time_mark INTO m;
  PERFORM alm.new_epoch();
  UPDATE alm.operators SET time_mark = m, seq = greatest(seq, last_seq) + 1, reopened = false, session = pg_backend_pid(), session_start = alm.session_start() WHERE id = op RETURNING seq INTO n;
  RETURN n;
END $$;

-- Advances the time mark by the time that has passed on the operator process's own monotonic clock, or to the resource's
-- clock if that is later. So the mark keeps up even while the resource's clock is wrong. Each operator process has a mark
-- of its own, so that two of them do not count the same second twice.
CREATE FUNCTION alm.tick(op text, elapsed_ms double precision) RETURNS bigint LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE n bigint; m timestamptz;
BEGIN
  IF elapsed_ms IS NULL OR elapsed_ms < 0 THEN RAISE EXCEPTION 'elapsed_ms must not be negative'; END IF;
  IF (SELECT lineage <> alm.lineage() OR started <> pg_postmaster_start_time() FROM alm.state) THEN PERFORM alm.refuse('instance_changed'); END IF;
  UPDATE alm.operators SET time_mark = greatest(time_mark + elapsed_ms * interval '1 millisecond', alm.clock()), seq = seq + 1
    WHERE id = op AND session = pg_backend_pid() AND session_start = alm.session_start() RETURNING seq, time_mark INTO n, m;
  -- A person reopened the resource, or another process started under this name. This one must start again.
  IF n IS NULL THEN PERFORM alm.refuse('operator_replaced'); END IF;
  UPDATE alm.state SET time_mark = greatest(time_mark, m);
  RETURN n;
END $$;

CREATE FUNCTION alm.end_session(victim int, age interval, why text) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE r name; l interval := (SELECT max_transaction FROM alm.config);
BEGIN
  SELECT usename INTO r FROM pg_stat_activity WHERE pid = victim;
  IF NOT pg_terminate_backend(victim) THEN RETURN false; END IF;
  INSERT INTO alm.ended_sessions (pid, role_name, age, max_age, ended_by, reason) VALUES (victim, r, age, l, session_user, why);
  -- The table row is lost if the caller rolls back. The server's log is not.
  RAISE LOG 'ALM ended session % of % after % (limit %), for %: %', victim, r, age, l, session_user, why;
  RETURN true;
END $$;

-- Ends every agent transaction older than the limit, idle or running. Returns how many.
CREATE FUNCTION alm.enforce_limit() RETURNS int LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*) FILTER (WHERE alm.end_session(a.pid, clock_timestamp() - a.xact_start, 'transaction_limit'))::int
  FROM pg_stat_activity a JOIN alm.agents g ON g.role_name = a.usename
  WHERE a.xact_start < clock_timestamp() - (SELECT max_transaction FROM alm.config) $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- Without the operator process
-- ---------------------------------------------------------------------------------------------------------------------------

-- The session whose open transaction has entered this key, and since when that is open. Nulls when there is none.
--
-- KNOWN LIMIT: also nulls when the agent entered while a person's transaction that had called alm.protect for the key was still open.
-- The foreign key to alm.marks then locks the same row, and its xmax names both transactions. An agent cannot cause this by itself.
CREATE FUNCTION alm.holder(k text, OUT victim int, OUT since timestamptz) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE holder xid;
BEGIN
  PERFORM pg_stat_clear_snapshot();
  -- An open transaction that raised the mark has put its id in the xmax of the row version everyone else sees.
  SELECT xmax INTO holder FROM alm.marks WHERE key = k;
  SELECT l.pid, a.xact_start INTO victim, since FROM pg_locks l JOIN pg_stat_activity a USING (pid)
    WHERE l.locktype = 'transactionid' AND l.transactionid = holder AND l.mode = 'ExclusiveLock' AND l.granted AND l.pid <> pg_backend_pid();
END $$;

-- For an owner that is kept waiting: ends the session that holds the key, if its transaction is older than the limit. It
-- needs no operator process, so it does not ask for a fresh time mark. It lets nobody write: `enter` still decides that.
-- Returns the ended session's pid, or null when nobody holds the key.
CREATE FUNCTION alm.evict(token text) RETURNS int LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE g jsonb := alm.verify(token); m alm.marks; victim int; since timestamptz; age interval;
BEGIN
  SELECT * INTO m FROM alm.marks WHERE key = g->>'key';
  IF (g->>'generation')::bigint < m.generation THEN PERFORM alm.refuse('superseded'); END IF;
  IF g->>'epoch' <> (SELECT epoch FROM alm.current_epoch) THEN PERFORM alm.refuse('issued_before_recovery'); END IF;
  IF (SELECT alm.may_have_expired(greatest(alm.clock(), time_mark), m.issued, (g->>'expires')::timestamptz) FROM alm.state) THEN PERFORM alm.refuse('expired'); END IF;
  SELECT h.victim, h.since INTO victim, since FROM alm.holder(g->>'key') h;
  IF victim IS NULL THEN RETURN NULL; END IF;
  age := clock_timestamp() - since;
  IF age <= (SELECT max_transaction FROM alm.config) THEN PERFORM alm.refuse('holder_within_limit'); END IF;
  IF NOT alm.end_session(victim, age, 'evicted_by_new_owner') THEN RETURN NULL; END IF;
  RETURN victim;
END $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- A person's decisions (superuser only)
-- ---------------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION alm.setup(ws text, res text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO alm.config (workspace, resource) VALUES (ws, res);
  INSERT INTO alm.state VALUES (true, alm.clock(), alm.lineage(), pg_postmaster_start_time());
  INSERT INTO alm.current_epoch VALUES (true, encode(alm.gen_random_bytes(32), 'hex'));
END $$;

-- Opens the resource for an operator process that is new, or after a recovery or an untrusted clock. Whoever calls it says
-- that this is the right database and that its clock is right. Writes start
-- once the operator process does. The new epoch makes every earlier grant useless.
CREATE FUNCTION alm.reopen(op text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t timestamptz;
BEGIN
  PERFORM alm.lock_openings();
  t := alm.clock();
  INSERT INTO alm.operators (id, time_mark, seq, reopened) VALUES (op, t, 0, true)
    ON CONFLICT (id) DO UPDATE SET time_mark = t, session = NULL, session_start = NULL, reopened = true;
  DELETE FROM alm.operators WHERE id <> op;
  UPDATE alm.state SET time_mark = t, lineage = alm.lineage(), started = pg_postmaster_start_time();
  PERFORM alm.new_epoch();
END $$;

-- Stores what ALM says about a key, and returns the version that is stored afterwards. A person copies it from ALM: nothing here asks ALM,
-- and ALM does not call. `approved`: the release that may be written, or null when nothing is approved. `still_open`: the versions of the
-- freezes that are open in ALM.
--
-- Only a higher version changes anything. An older one is no error: the answer says which one is stored. So a state can come late, twice
-- or out of order. The same version with other content is refused, with one exception: a row that was made again after a loss takes the
-- last version once more, because it does not know what that one said.
--
-- It does not end a deployment that is running, and is refused with `approval_busy` if one holds the approval for more than 0.9 seconds.
-- To stop one, call alm.freeze first.
CREATE FUNCTION alm.apply(k text, v bigint, approved text, still_open bigint[]) RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET lock_timeout = '900ms' AS $$
DECLARE a alm.approvals; list bigint[] := (SELECT coalesce(array_agg(DISTINCT n ORDER BY n), '{}') FROM unnest(still_open) n);
BEGIN
  -- A stricter level would not see what was noted after the transaction began.
  IF current_setting('transaction_isolation') <> 'read committed' THEN PERFORM alm.refuse('isolation_not_allowed'); END IF;
  -- A missing list must not pass for an empty one, which lifts freezes.
  IF v IS NULL OR still_open IS NULL OR array_position(still_open, NULL) IS NOT NULL OR v < ANY (still_open) THEN PERFORM alm.refuse('malformed_state'); END IF;
  IF approved IS NOT NULL AND list <> '{}' THEN PERFORM alm.refuse('approved_and_frozen'); END IF;
  BEGIN
    SELECT * INTO a FROM alm.approvals WHERE key = k FOR UPDATE;
  EXCEPTION WHEN lock_not_available THEN PERFORM alm.refuse('approval_busy');
  END;
  IF a.key IS NULL THEN PERFORM alm.refuse('unknown_key'); END IF;
  IF v < a.version THEN RETURN a.version; END IF;
  IF v = a.version AND NOT a.remade THEN
    IF approved IS DISTINCT FROM a.release OR list <> a.open_freezes THEN PERFORM alm.refuse('version_conflict'); END IF;
    RETURN v;
  END IF;
  UPDATE alm.approvals SET version = v, release = approved, open_freezes = list, remade = false WHERE key = k;
  INSERT INTO alm.approval_seen VALUES (k, v) ON CONFLICT (key) DO UPDATE SET version = v;
  UPDATE alm.freezes f SET ended = alm.clock() WHERE key = k AND ended IS NULL AND alm.is_over(f);
  RETURN v;
END $$;

-- Notes the number that ALM gave to a freeze that was made here. The answer: `open`, or `lifted` if ALM has approved something since.
--
-- A number can be replaced, or one typing mistake would keep the key closed for good. A wrong one is refused where that can be seen: ALM's
-- numbers rise, and it heard of this freeze after it began, so the number is above `began`; and no two freezes have the same one. A
-- wrong number that passes both is believed. If the freeze was found to be over, it stays so, whatever is noted later.
CREATE FUNCTION alm.note_freeze(k text, name text, v bigint) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET lock_timeout = '900ms' AS $$
DECLARE f alm.freezes;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN PERFORM alm.refuse('isolation_not_allowed'); END IF;
  BEGIN
    PERFORM 1 FROM alm.approvals WHERE key = k FOR UPDATE;
  EXCEPTION WHEN lock_not_available THEN PERFORM alm.refuse('approval_busy');
  END;
  SELECT * INTO f FROM alm.freezes WHERE key = k AND request = name;
  IF NOT FOUND THEN PERFORM alm.refuse('unknown_freeze'); END IF;
  IF f.finished IS NULL THEN PERFORM alm.refuse('freeze_pending'); END IF;
  IF (v > f.began) IS NOT TRUE THEN PERFORM alm.refuse('number_too_old: the database had version ' || f.began || ' when this freeze began'); END IF;
  IF EXISTS (SELECT FROM alm.freezes WHERE key = k AND version = v AND request <> name) THEN PERFORM alm.refuse('number_of_another_freeze'); END IF;
  UPDATE alm.freezes SET version = v WHERE key = k AND request = name;
  UPDATE alm.freezes o SET ended = alm.clock() WHERE key = k AND request = name AND ended IS NULL AND alm.is_over(o);
  RETURN (SELECT CASE WHEN ended IS NULL THEN 'open' ELSE 'lifted' END FROM alm.freezes WHERE key = k AND request = name);
END $$;

-- Switches the check off for a key. `v` is the version that ALM gave to the same decision there. After this, a grant without an approval is
-- enough. It opens the key, so it follows the rules of an approval: a newer version, and no freeze of this database that ALM has not
-- lifted with it. Repeated with the same version, it changes nothing. alm.require_approval switches the check on again, closed.
--
-- It locks what a deployment does, in the same order (the mark, the table, the approval), after the row in alm.protected.
CREATE FUNCTION alm.waive_approval(k text, v bigint) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET lock_timeout = '900ms' AS $$
DECLARE t regclass; checked boolean; last bigint; names text;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN PERFORM alm.refuse('superuser_only'); END IF;
  -- A stricter level would not see a freeze that came after the transaction began.
  IF current_setting('transaction_isolation') <> 'read committed' THEN PERFORM alm.refuse('isolation_not_allowed'); END IF;
  BEGIN
    PERFORM 1 FROM alm.protected WHERE key = k ORDER BY relid FOR UPDATE;
    SELECT needs_approval INTO checked FROM alm.marks WHERE key = k FOR NO KEY UPDATE;
    IF NOT FOUND THEN PERFORM alm.refuse('unknown_key'); END IF;
    FOR t IN SELECT relid FROM alm.protected WHERE key = k ORDER BY relid LOOP EXECUTE format('DROP TRIGGER IF EXISTS alm_release ON %s', t); END LOOP;
    PERFORM 1 FROM alm.approvals WHERE key = k FOR UPDATE;
  EXCEPTION WHEN lock_not_available THEN PERFORM alm.refuse('approval_busy');
  END;
  SELECT max(version) INTO last FROM (SELECT version FROM alm.approvals WHERE key = k UNION ALL SELECT version FROM alm.approval_seen WHERE key = k) x;
  IF NOT checked AND NOT EXISTS (SELECT FROM alm.approvals WHERE key = k) THEN
    IF v IS DISTINCT FROM last THEN PERFORM alm.refuse('approval_not_checked'); END IF;
    RETURN; -- the answer to the first call was lost
  END IF;
  IF (v > coalesce(last, 0)) IS NOT TRUE THEN PERFORM alm.refuse('version_not_newer: ' || coalesce(last, 0) || ' is stored'); END IF;
  SELECT string_agg(request, ', ' ORDER BY request) INTO names FROM alm.freezes f WHERE key = k AND NOT alm.is_over(f) AND (finished IS NULL OR (version < v) IS NOT TRUE);
  IF names IS NOT NULL THEN PERFORM alm.refuse('freeze_open: ' || names); END IF;
  UPDATE alm.freezes SET ended = alm.clock() WHERE key = k AND ended IS NULL;
  INSERT INTO alm.approval_seen VALUES (k, v) ON CONFLICT (key) DO UPDATE SET version = v;
  DELETE FROM alm.approvals WHERE key = k;
  UPDATE alm.protected SET (release_column, may_change, may_fill) = ROW (NULL, '{}', '{}') WHERE key = k;
  UPDATE alm.marks SET needs_approval = false WHERE key = k;
END $$;

-- The agent session that keeps a freeze from locking the approval, and since when its transaction is open. Nulls when it is not an
-- agent's. An agent only ever has a shared lock on the approval, so where not even that can be had, someone else is in the way. And
-- it has one only after it began to write to a table under the key, not when it has merely entered or read.
--
-- KNOWN LIMIT: that is seen from its lock on the table. An agent that has entered and only took that lock, with LOCK TABLE or EXPLAIN,
-- looks the same, and is ended if someone else shares the approval at that moment.
CREATE FUNCTION alm.in_the_way(k text, OUT victim int, OUT since timestamptz) LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  BEGIN
    PERFORM 1 FROM alm.approvals WHERE key = k FOR SHARE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN RETURN;
  END;
  SELECT h.victim, h.since INTO victim, since FROM alm.holder(k) h JOIN pg_stat_activity a ON a.pid = h.victim JOIN alm.agents ON role_name = a.usename
    WHERE EXISTS (SELECT FROM pg_locks l JOIN alm.protected p ON p.relid = l.relation WHERE p.key = k AND l.pid = h.victim AND l.mode = 'RowExclusiveLock' AND l.granted
      AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()));
END $$;

-- Freezes a key here, without ALM, and answers with the id of this freeze. Once it has answered, nothing lands under the key until ALM has
-- lifted it: a person records it in ALM with that id as the nonce, notes the number with alm.note_freeze, and then stores a later approval
-- with alm.apply. `name` is the caller's own. After a lost answer or a failure, call it again with the same name and the same reason: that
-- finishes it, or returns the first answer. A name is used up once its freeze was lifted.
--
-- It has two halves, each with a commit of its own. The first says that a freeze is pending. From then on nobody enters the key, so at
-- most one deployment can still be in the way: the one that had entered. The second locks the approval, which waits for that one, and
-- marks the freeze as finished. The deployment has 0.9 seconds to end by itself. Then its session is ended, if it is what holds the
-- approval. After three waits this is refused with `freeze_not_done`: the freeze stays pending, and the key stays closed.
--
-- Whoever gets the lock finishes every pending freeze of the key.
--
-- A procedure, because it commits before it answers. Inside a transaction that is still open it fails.
CREATE PROCEDURE alm.freeze(k text, name text, why text, INOUT answer uuid DEFAULT NULL) LANGUAGE plpgsql AS $$
DECLARE checked boolean; f alm.freezes; h record; ended int; other text;
BEGIN
  SELECT needs_approval INTO checked FROM alm.approvals JOIN alm.marks USING (key) WHERE key = k;
  IF NOT FOUND THEN PERFORM alm.refuse('unknown_key'); END IF;
  IF NOT checked THEN PERFORM alm.refuse('approval_not_checked'); END IF;
  SET LOCAL lock_timeout = '900ms';
  INSERT INTO alm.freezes (key, request, reason, began, at) SELECT k, name, why, version, greatest(alm.clock(), (SELECT time_mark FROM alm.state)) FROM alm.approvals WHERE key = k ON CONFLICT (key, request) DO NOTHING;
  COMMIT; -- pending
  -- Read again: someone else can have used the name before, or at this moment.
  SELECT * INTO f FROM alm.freezes WHERE key = k AND request = name;
  IF NOT FOUND THEN PERFORM alm.refuse('unknown_key'); END IF;
  IF f.reason IS DISTINCT FROM why AND NOT alm.is_over(f) THEN
    PERFORM alm.refuse(format('freeze_name_in_use: %s is %s with another reason, so the key is frozen already. Use a new name to add this freeze', name, CASE WHEN f.finished IS NULL THEN 'pending' ELSE 'open' END));
  END IF;
  IF f.finished IS NULL THEN -- otherwise nothing has to wait, and a repeated request disturbs nobody
    FOR attempt IN 1..3 LOOP
      SET LOCAL lock_timeout = '900ms';
      BEGIN
        PERFORM 1 FROM alm.approvals WHERE key = k FOR UPDATE;
        -- The check was switched off during the wait. This would be a success that stops nobody. It stays pending, which does.
        IF NOT FOUND THEN PERFORM alm.refuse('unknown_key'); END IF;
        UPDATE alm.freezes SET finished = greatest(alm.clock(), at) WHERE key = k AND finished IS NULL;
        EXIT;
      EXCEPTION WHEN lock_not_available THEN NULL;
      END;
      IF attempt = 3 THEN PERFORM alm.refuse('freeze_not_done'); END IF;
      SELECT * INTO h FROM alm.in_the_way(k);
      IF h.victim IS DISTINCT FROM ended THEN -- once is enough, also if it takes long to go
        PERFORM alm.end_session(h.victim, clock_timestamp() - h.since, 'approval_frozen') WHERE h.victim IS NOT NULL;
        ended := h.victim;
      END IF;
      COMMIT; -- the record of the ended session, which must outlive a freeze that fails, and the lock that in_the_way took
    END LOOP;
    COMMIT;
    SELECT * INTO f FROM alm.freezes WHERE key = k AND request = name;
  END IF;
  IF alm.is_over(f) THEN PERFORM alm.refuse('freeze_name_used: ' || name || ' was lifted, and nothing is frozen by this call. Use a new name'); END IF;
  answer := f.id;
  SELECT min(request) INTO other FROM alm.freezes WHERE key = k AND finished IS NULL;
  IF other IS NOT NULL THEN RAISE NOTICE 'ALM freeze % is not finished: repeat it', other; END IF;
  COMMIT;
END $$;

-- ---------------------------------------------------------------------------------------------------------------------------
-- Privileges: nothing by default
-- ---------------------------------------------------------------------------------------------------------------------------

DO $$ DECLARE x regclass; f regprocedure; BEGIN
  FOR x IN SELECT oid FROM pg_class WHERE relnamespace = 'alm'::regnamespace AND relkind = 'r' LOOP EXECUTE format('ALTER TABLE %s OWNER TO alm_owner', x); END LOOP;
  FOR f IN SELECT p.oid FROM pg_proc p WHERE pronamespace = 'alm'::regnamespace AND NOT EXISTS (SELECT FROM pg_depend WHERE objid = p.oid AND deptype = 'e') LOOP
    EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC', f);
    IF (SELECT prosecdef FROM pg_proc WHERE oid = f) THEN EXECUTE format('ALTER FUNCTION %s OWNER TO alm_owner', f); END IF;
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA alm TO alm_owner, alm_operator;
GRANT EXECUTE ON FUNCTION alm.refuse(text), alm.clock(), alm.lineage() TO alm_owner;
GRANT EXECUTE ON FUNCTION alm.operator_start(text, bigint), alm.tick(text, double precision), alm.enforce_limit(), alm.weakened() TO alm_operator;

-- Makes a login role an agent. The table privileges it needs are granted separately.
CREATE FUNCTION alm.add_agent(r name, id text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO alm.agents VALUES (r, id);
  EXECUTE format('GRANT USAGE ON SCHEMA alm TO %I', r);
  EXECUTE format('GRANT EXECUTE ON FUNCTION alm.epoch(), alm.enter(text), alm.evict(text) TO %I', r);
END $$;
REVOKE ALL ON FUNCTION alm.add_agent(name, text) FROM PUBLIC;
