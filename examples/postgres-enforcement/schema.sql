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
-- What is approved, one row for each key that needs it. No `release`: nothing yet. Every approval and every freeze raises the
-- version, so a grant that names an earlier one stays useless. The version has nothing to do with the generation (who owns the
-- work) or the epoch (recovery).
CREATE TABLE alm.approvals (key text PRIMARY KEY REFERENCES alm.marks, version bigint NOT NULL DEFAULT 0, release text, frozen boolean NOT NULL DEFAULT false);
-- Every freeze request, and its answer. No `version`: it is pending, and the key is closed until it is finished. There is no foreign
-- key, because its check would lock a row that others hold, and a freeze must be able to say that it is coming without waiting.
CREATE TABLE alm.freezes (key text, request text, version bigint, at timestamptz NOT NULL, PRIMARY KEY (key, request));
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
      expires = CASE WHEN entered_by = me AND generation = gen THEN greatest(expires, exp) ELSE exp END
    WHERE key = g->>'key' AND generation <= gen RETURNING issued, xmin INTO newest, writer;
  IF NOT FOUND THEN PERFORM alm.refuse('superseded'); END IF;
  -- In a savepoint the row carries the savepoint's own id, and `evict` could not find the session behind it.
  IF writer <> me::xid THEN PERFORM alm.refuse('savepoint_not_allowed'); END IF;
  -- After the wait for the mark, so whoever was waiting for it when the freeze came does not slip through.
  IF EXISTS (SELECT FROM alm.freezes WHERE key = g->>'key' AND version IS NULL) THEN PERFORM alm.refuse('freeze_pending'); END IF;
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

-- Runs before every statement that writes to a protected table. It locks the approval after the key's mark and the epoch, which
-- enter has locked, and before the table's rows. A freeze and an approval lock the approval and never a mark, the epoch or a row
-- of the table, so neither can deadlock with this.
CREATE FUNCTION alm.guard() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE m alm.marks; a alm.approvals;
BEGIN
  SELECT * INTO m FROM alm.marks WHERE key = TG_ARGV[0] AND entered_by = pg_current_xact_id();
  IF NOT FOUND THEN PERFORM alm.refuse('no_grant'); END IF;
  IF m.needs_approval THEN
    -- This trigger runs once for a statement and cannot see what is written. guard_release can, so it has to be there.
    IF NOT alm.checks_release(TG_RELID) THEN PERFORM alm.refuse('release_not_checked'); END IF;
    -- Removing the newest row could bring an earlier release back, and there is no written release to compare.
    IF TG_OP IN ('DELETE', 'TRUNCATE') THEN PERFORM alm.refuse('removal_not_approved'); END IF;
    IF TG_OP = 'INSERT' AND EXISTS (SELECT FROM alm.too_wide(TG_RELID, session_user)) THEN PERFORM alm.refuse('insert_not_limited'); END IF;
    IF m.grant_approval IS NULL OR m.grant_release IS NULL THEN PERFORM alm.refuse('approval_missing'); END IF;
    -- Locked until this transaction ends, so a freeze cannot commit between this check and the commit.
    SELECT * INTO a FROM alm.approvals WHERE key = m.key FOR SHARE;
    IF a.frozen THEN PERFORM alm.refuse('approval_frozen'); END IF;
    IF a.release IS NULL THEN PERFORM alm.refuse('not_approved'); END IF;
    IF m.grant_approval <> a.version::text THEN PERFORM alm.refuse('approval_changed'); END IF;
    IF m.grant_release <> a.release THEN PERFORM alm.refuse('wrong_release'); END IF;
    -- Who had entered before a freeze came may finish, but not for longer than the freeze waits. This matters when it was cut short.
    IF EXISTS (SELECT FROM alm.freezes WHERE key = m.key AND version IS NULL AND at < alm.clock() - interval '900 ms') THEN PERFORM alm.refuse('freeze_pending'); END IF;
  END IF;
  -- Everything about time comes after the waits.
  IF alm.may_have_expired(alm.trusted_now(), m.issued, m.expires) THEN PERFORM alm.refuse('expired'); END IF;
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
-- row, where its column privileges must allow no more. Never list a column that decides which row is the current one. Until something
-- is approved, every write under the key is refused. Every table under the key needs this call. Another call replaces the lists.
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
  INSERT INTO alm.approvals (key) VALUES (k) ON CONFLICT DO NOTHING;
  UPDATE alm.marks SET needs_approval = true WHERE key = k;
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
  UNION ALL SELECT format('freeze %s of key %s is not finished, so the key is closed: repeat it', request, key) FROM alm.freezes WHERE version IS NULL
  UNION ALL SELECT format('table %s: role %s %s', relid::regclass, role_name, w) FROM alm.agents JOIN pg_roles r ON r.rolname = role_name
    CROSS JOIN alm.protected JOIN alm.marks USING (key) CROSS JOIN alm.too_wide(relid, role_name) w WHERE needs_approval AND NOT r.rolsuper
  -- The sequences that belong to the table, and those that its defaults use.
  UNION ALL SELECT format('table %s: role %s may set sequence %s, and so the order of the rows', relid::regclass, role_name, s.oid::regclass) FROM alm.agents JOIN pg_roles r ON r.rolname = role_name
    CROSS JOIN alm.protected JOIN alm.marks USING (key) JOIN pg_class s ON s.relkind = 'S' AND (
      EXISTS (SELECT FROM pg_depend WHERE classid = 'pg_class'::regclass AND objid = s.oid AND refclassid = 'pg_class'::regclass AND refobjid = relid)
      OR EXISTS (SELECT FROM pg_depend d JOIN pg_attrdef a ON d.classid = 'pg_attrdef'::regclass AND d.objid = a.oid WHERE a.adrelid = relid AND d.refclassid = 'pg_class'::regclass AND d.refobjid = s.oid))
    WHERE needs_approval AND NOT r.rolsuper AND EXISTS (SELECT FROM pg_roles o WHERE pg_has_role(r.oid, o.oid, 'MEMBER') AND has_sequence_privilege(o.oid, s.oid, 'UPDATE'))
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
-- KNOWN LIMIT: also nulls when a person ran alm.protect or alm.require_approval for the key during that transaction. The foreign key
-- to alm.marks then locks the same row, and its xmax names both transactions. An agent cannot cause this by itself.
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

-- Approves a release under a key, and returns the new version. `seen` is the version that the caller has looked at. If a freeze or
-- another approval came since, this is refused, so neither a late nor a repeated call can undo it. It is the only way to lift a
-- freeze: the work goes on under a new version, and grants that name an earlier one stay refused. A freeze that is still pending
-- has to be finished first, or this could undo one that its author never saw.
CREATE FUNCTION alm.approve(k text, approved text, seen bigint) RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET lock_timeout = '900ms' AS $$
DECLARE v bigint;
BEGIN
  -- A stricter level would not see a freeze that came after the transaction began.
  IF current_setting('transaction_isolation') <> 'read committed' THEN PERFORM alm.refuse('isolation_not_allowed'); END IF;
  BEGIN
    SELECT version INTO v FROM alm.approvals WHERE key = k FOR UPDATE;
  EXCEPTION WHEN lock_not_available THEN PERFORM alm.refuse('approval_busy');
  END;
  IF v IS NULL THEN PERFORM alm.refuse('unknown_key'); END IF;
  -- After the wait. A freeze that becomes pending later waits for this transaction, and then freezes what it approved.
  IF EXISTS (SELECT FROM alm.freezes WHERE key = k AND version IS NULL) THEN PERFORM alm.refuse('freeze_pending'); END IF;
  IF v IS DISTINCT FROM seen THEN PERFORM alm.refuse('approval_changed'); END IF;
  UPDATE alm.approvals SET version = version + 1, release = approved, frozen = false WHERE key = k RETURNING version INTO v;
  RETURN v;
END $$;

-- The agent session that keeps a freeze from locking the approval, and since when its transaction is open. Nulls when it is not an
-- agent's. An agent only ever has a shared lock on the approval, so where not even that can be had, someone else is in the way. And
-- it has one only after it began to write to a table under the key, not when it has merely entered.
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

-- Freezes the approval of a key, and answers with the version that this made. Once it has answered, nothing lands under the key
-- until something is approved again. `request_id` is the caller's own name for this freeze: after a lost answer or a failure, call it
-- again with the same one. That finishes it, or returns the first answer and changes nothing, also when it has been lifted since.
--
-- It has two halves, each with a commit of its own. The first says that a freeze is pending. From then on nobody enters the key and
-- nothing is approved under it, so at most one deployment can still be in the way: the one that had entered. The second locks the
-- approval and freezes it. That deployment has 0.9 seconds to finish. Then its session is ended, if it is what holds the approval.
-- After three waits this is refused with `freeze_not_done`: the freeze stays pending, and the key stays closed.
--
-- Whoever gets the lock finishes every pending freeze of the key. Each gets a version of its own, so that someone who has seen one
-- cannot lift another.
--
-- A procedure, because it commits before it answers. Inside a transaction that is still open it fails.
CREATE PROCEDURE alm.freeze(k text, request_id text, INOUT answer bigint DEFAULT NULL) LANGUAGE plpgsql AS $$
DECLARE checked boolean; n bigint; h record; ended int; other text;
BEGIN
  SELECT needs_approval INTO checked FROM alm.approvals JOIN alm.marks USING (key) WHERE key = k;
  IF NOT FOUND THEN PERFORM alm.refuse('unknown_key'); END IF;
  IF NOT checked THEN PERFORM alm.refuse('approval_not_checked'); END IF;
  -- Before anything waits, so that a repeated request disturbs nobody.
  SELECT version INTO answer FROM alm.freezes WHERE key = k AND request = request_id;
  IF answer IS NULL THEN
    SET LOCAL lock_timeout = '900ms';
    INSERT INTO alm.freezes (key, request, at) VALUES (k, request_id, alm.clock()) ON CONFLICT DO NOTHING;
    COMMIT; -- pending
    FOR attempt IN 1..3 LOOP
      SET LOCAL lock_timeout = '900ms';
      BEGIN
        PERFORM 1 FROM alm.approvals WHERE key = k FOR UPDATE;
        UPDATE alm.freezes f SET version = a.version + p.place
          FROM alm.approvals a, (SELECT request, row_number() OVER (ORDER BY at, request) AS place FROM alm.freezes WHERE key = k AND version IS NULL) p
          WHERE a.key = k AND f.key = k AND f.request = p.request;
        GET DIAGNOSTICS n = ROW_COUNT;
        -- None is left when another call has finished this request, and perhaps someone has lifted it since.
        IF n > 0 THEN UPDATE alm.approvals SET version = version + n, frozen = true WHERE key = k; END IF;
        SELECT version INTO answer FROM alm.freezes WHERE key = k AND request = request_id;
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
  END IF;
  SELECT min(request) INTO other FROM alm.freezes WHERE key = k AND version IS NULL;
  IF other IS NOT NULL THEN RAISE NOTICE 'ALM freeze % is not finished: repeat it', other;
  ELSIF NOT (SELECT frozen FROM alm.approvals WHERE key = k) THEN RAISE NOTICE 'ALM freeze % was lifted: nothing is frozen now', request_id;
  END IF;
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
