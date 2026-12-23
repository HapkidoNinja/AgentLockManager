// Merge check state inside a workspace's Coordinator Durable Object (docs/issues/007).
//
// The webhook handler (webhook.ts) records which pull requests to check; it does no GitHub
// I/O itself. This module keeps those pull requests ("watches") in the object's SQLite
// storage, beside the engine's tables but separate from them, and keeps each one's check
// run current:
//
//  - track(): a webhook asked for a check. The watch becomes due now.
//  - noteCommits(): after every engine commit, a lease change (grant, release, expiry,
//    takeover) on a path key makes every watch with a changed file under that key due, a
//    gate result (issue 018) makes due the watches on that commit, and a settings change
//    makes every watch due.
//  - flush(): run from the object's alarm. For each due watch it fetches what it needs from
//    GitHub, asks the engine (checkChange) and posts a new check run if the answer changed.
//    A failure is retried with backoff, and GitHub I/O never runs inside a client's request.
//    A watch that keeps failing is never dropped (issue 057): it is retried every 15 minutes,
//    and a passing check run it can no longer keep current is replaced by a failing one if
//    GitHub accepts it, so a stale pass cannot merge.
//  - A pull request that is not watched because the workspace is at its limit has no check that follows
//    the leases, but an earlier pass may still stand on its commit (issue 116). It is kept in a table of its
//    own until a failing run that says so is known to be on the commit: see "Refused at the watch limit".
//  - Each time a commit's verdict changes (passed, blocked by leases, failed) the posting also
//    writes one `merge_check` ledger row, for the pilot metrics (issue 087).
//
// The rules are the engine's. This module only stores, schedules and posts. GitHub
// credentials are read from the environment for each flush and are never stored.

import type { CoordinationEngine } from "../core/engine";
import { mergeVerdict, type MergeVerdict } from "../core/metrics";
import { ALL_PATHS, canonicalPath, coversPath, isPathKey, parseFilePath, parsePathKey, type PathPattern } from "../core/paths";
import type { WatchedChanges } from "../core/token-history";
import type { LedgerEvent } from "../core/types";
import { ledgerTail } from "../dashboard/live";
import { sendAlert } from "../ops/canary";
import { errorFields, opsEvent } from "../ops/events";
import { GitHubApiError, GitHubClient, MAX_LISTED_FILES, type FetchLike } from "./api";
import { CHECK_NAME, changedPaths, pullFacts, type PullFacts, type PullRef } from "./mapping";
import { renderCheck, renderRefused, renderUnverified } from "./report";
import type { ResyncRequest, ResyncResult } from "./resync";

/** The GitHub App settings the Coordinator reads (docs/github-app.md). */
export interface GitHubEnv {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_API_URL?: string;
  /** Where the alert for a merge check that keeps failing goes (docs/issues/076). Unset: it is only logged. */
  ALERT_WEBHOOK_URL?: string;
}

/** What the webhook handler asks the Coordinator to check. */
export interface TrackRequest {
  ref: PullRef;
  /** The pull request as the webhook delivered it. Absent: fetch it (re-run requests carry no body). */
  facts?: PullFacts;
  /** Link from the check run to the workspace's dashboard. */
  detailsUrl?: string;
}

interface Watch {
  /**
   * Which watch of the pull request this is (issue 117). Closing a pull request ends its watch and reopening starts another,
   * so a check still under way for the old one can tell that it is over. Absent on watches stored before this.
   */
  id?: string;
  ref: PullRef;
  facts?: PullFacts;
  /** What the last known facts declared, kept while `facts` are fetched again: retention still needs it (docs/issues/129). */
  declared?: Declared;
  /** The changed files listed for a head SHA. The paths themselves are in github_pull_files. */
  files?: { sha: string; count: number; complete: boolean };
  detailsUrl?: string;
  /** The last check run posted: for which SHA, with which decision. `conclusion` is absent on watches stored before issue 057. */
  posted?: { sha: string; digest: string; checkRunId: number; conclusion?: "success" | "failure"; verdict?: MergeVerdict };
  /** Post even if the decision is unchanged (a webhook asked for a fresh run). */
  force: boolean;
  failures: number;
  /** An alert went out for the present run of failures (docs/issues/076). Cleared by a success. */
  alerted?: boolean;
}

interface Declared {
  agentId: string;
  fences: PullFacts["fences"];
}

interface Row {
  watch: Watch;
  /** Goes up when something changes for this watch. It starts again with each watch, so it says nothing without `watch.id`. */
  mark: number;
  dueAt: number | null;
}

/** A pull request left unwatched at the limit (issue 116). */
interface Refusal {
  ref: PullRef;
  detailsUrl?: string;
  /** The tenant's limit. Absent in the default tenant, which has none of its own. */
  limit?: number;
  failures: number;
}

interface RefusedRow {
  refusal: Refusal;
  /** The commit to post on, or the one posted on. Null: GitHub is asked for the head first. */
  sha: string | null;
  /** New each time the row becomes due, so a post under way does not settle a later request. */
  mark: string;
  /** Null once a failing run is known to be on `sha`. */
  dueAt: number | null;
}

/** Most pull requests watched per workspace. The least recently requested is dropped first. */
export const MAX_WATCHES = 500;
/** Watches synced per alarm run. The rest stay due, and the alarm fires again at once. */
const BATCH = 10;
/** After this many failed attempts in a row, a passing check run is replaced by a failing one (issue 057). Retries go on. */
export const MAX_FAILURES = 8;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const READ_BATCH = 500;
/** Most refused pull requests remembered per workspace. One already given its failing run makes room for another. */
export const MAX_REFUSED = 2000;
/** Failing runs for refused pull requests: this many at once, then one each REFUSED_SPACING_MS, so a flood leaves GitHub's API budget to the watches. */
const REFUSED_BURST = 10;
const REFUSED_SPACING_MS = 6_000;
/** Pull requests an alert names. The rest are counted. */
const MAX_NAMED = 10;
const LEASE_EVENTS: ReadonlySet<string> = new Set(["claim_granted", "release", "expire", "takeover"]);
const ESCALATION_EVENTS: ReadonlySet<string> = new Set(["escalation_requested", "escalation_granted", "escalation_ended"]);
/** The commit a `gate_result` ledger row is for: the engine writes the SHA first in its detail. */
const GATE_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})(?: |$)/;
/** The digest of the failing run posted when a watch keeps failing. It never equals a real decision's. */
const UNVERIFIED = "unverified";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS github_pulls (
     repo_id INTEGER NOT NULL, number INTEGER NOT NULL, watch TEXT NOT NULL,
     due_at INTEGER, mark INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     PRIMARY KEY (repo_id, number))`,
  "CREATE INDEX IF NOT EXISTS github_pulls_due ON github_pulls(due_at)",
  `CREATE TABLE IF NOT EXISTS github_pull_files (
     repo_id INTEGER NOT NULL, number INTEGER NOT NULL, path TEXT NOT NULL,
     PRIMARY KEY (repo_id, number, path))`,
  "CREATE INDEX IF NOT EXISTS github_pull_files_path ON github_pull_files(path)",
  `CREATE TABLE IF NOT EXISTS github_refused (
     repo_id INTEGER NOT NULL, number INTEGER NOT NULL, refusal TEXT NOT NULL,
     sha TEXT, due_at INTEGER, mark TEXT NOT NULL, since INTEGER NOT NULL,
     PRIMARY KEY (repo_id, number))`,
  "CREATE INDEX IF NOT EXISTS github_refused_due ON github_refused(due_at)",
  "CREATE TABLE IF NOT EXISTS github_meta (name TEXT PRIMARY KEY, value INTEGER NOT NULL)",
];

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** How long to wait after the nth failure in a row. */
function backoff(n: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** (n - 1), MAX_BACKOFF_MS);
}

function agentIdOf(facts: PullFacts): string | undefined {
  return facts.agent.source === "branch" || facts.agent.source === "trailer" ? facts.agent.agentId : undefined;
}

/** The agent a watched pull request names, and its fences: as last known, if they are being fetched again. */
function declaredBy(watch: Watch): Declared | undefined {
  if (!watch.facts?.agent) return watch.declared;
  const agentId = agentIdOf(watch.facts);
  return agentId === undefined ? undefined : { agentId, fences: watch.facts.fences ?? [] };
}

/** Whether a watch still describes the pull request GitHub lists. The list has no count of changed files, so that is not compared. */
function sameFacts(a: PullFacts, b: PullFacts): boolean {
  const key = (f: PullFacts) => JSON.stringify([f.state, f.headSha, f.headRef, f.author, f.agent, f.fences]);
  return key(a) === key(b);
}

export class GitHubWatcher {
  private readonly sql: SqlStorage;
  private readonly now: () => number;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly engine: CoordinationEngine,
    private readonly env: GitHubEnv,
    private readonly deps: { fetch?: FetchLike; now?: () => number } = {},
    /** The Durable Object's name, which has the tenant in it: names the workspace in alerts. */
    private readonly workspaceName?: string,
  ) {
    this.sql = storage.sql;
    this.now = deps.now ?? Date.now;
    for (const stmt of SCHEMA) this.sql.exec(stmt);
    this.normalizeStoredPaths();
  }

  /**
   * Changed files are stored in NFC (issue 037), so a case-sensitive workspace can find the files
   * under a key's literal prefix with an exact range scan. Rows stored before that are rewritten
   * once, guarded by a flag in github_meta. A workspace with no stored files has nothing to rewrite
   * and gets no flag, so an empty (or purged, docs/issues/071) workspace stores no row at all.
   */
  private normalizeStoredPaths(): void {
    if (this.sql.exec("SELECT 1 FROM github_meta WHERE name = 'paths_nfc'").toArray().length > 0) return;
    this.storage.transactionSync(() => {
      const rows = this.sql.exec("SELECT repo_id, number, path FROM github_pull_files").toArray() as { repo_id: number; number: number; path: string }[];
      if (rows.length === 0) return; // every row written from now on is NFC already
      for (const r of rows) {
        const nfc = r.path.normalize("NFC");
        if (nfc === r.path) continue;
        this.sql.exec("DELETE FROM github_pull_files WHERE repo_id = ? AND number = ? AND path = ?", r.repo_id, r.number, r.path);
        this.sql.exec("INSERT OR IGNORE INTO github_pull_files (repo_id, number, path) VALUES (?, ?, ?)", r.repo_id, r.number, nfc);
      }
      this.sql.exec("INSERT OR REPLACE INTO github_meta (name, value) VALUES ('paths_nfc', 1)");
    });
  }

  private get configured(): boolean {
    return Boolean(this.env.GITHUB_APP_ID && this.env.GITHUB_APP_PRIVATE_KEY);
  }

  // ----- Requests from the webhook handler -----

  /**
   * Records a pull request to check and makes it due now. With `maxWatches` (a tenant's limit, docs/issues/072), a
   * pull request not watched yet is refused at the limit: false, and it is due a failing run (issue 116). Without it,
   * the least recently requested one makes room, and is due one instead.
   */
  track(req: TrackRequest, maxWatches?: number): boolean {
    const { repoId, number } = req.ref;
    return this.storage.transactionSync(() => {
      const current = this.read(repoId, number);
      const refused = current ? undefined : this.readRefused(repoId, number);
      if (!current) {
        if (req.facts && req.facts.state !== "open") {
          this.closeRefused(repoId, number); // a closed one was edited: nothing to check, and no reason to refuse or drop anything
          return true;
        }
        if (maxWatches !== undefined && this.countWatches() >= maxWatches) {
          this.refuse(req.ref, { headSha: req.facts?.headSha, detailsUrl: req.detailsUrl, limit: maxWatches });
          return false;
        }
        if (!this.anyWatch()) this.setCursor(ledgerTail(this.engine, 0).maxSeq);
        this.evictForRoom();
        this.sql.exec("DELETE FROM github_refused WHERE repo_id = ? AND number = ?", repoId, number);
      }
      const watch: Watch = {
        id: current ? current.watch.id : crypto.randomUUID(),
        ref: req.ref,
        facts: req.facts,
        declared: current && !req.facts ? declaredBy(current.watch) : undefined,
        // Listed again on every request: the base branch, and so the diff, may have changed.
        files: undefined,
        detailsUrl: req.detailsUrl ?? current?.watch.detailsUrl ?? refused?.refusal.detailsUrl,
        posted: current?.watch.posted,
        force: true,
        failures: 0,
        alerted: current?.watch.alerted, // still the same outage until something succeeds
      };
      this.sql.exec(
        `INSERT INTO github_pulls (repo_id, number, watch, due_at, mark, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, number) DO UPDATE SET watch = excluded.watch, due_at = excluded.due_at, mark = excluded.mark, updated_at = excluded.updated_at`,
        repoId, number, JSON.stringify(watch), this.now(), (current?.mark ?? 0) + 1, this.now(),
      );
      return true;
    });
  }

  /** Stops watching a pull request (it was closed). The refused ones that have waited longest take the room, up to `maxWatches`. */
  forget(repoId: number, number: number, maxWatches: number = MAX_WATCHES): void {
    this.storage.transactionSync(() => {
      this.remove(repoId, number);
      this.closeRefused(repoId, number);
      const room = Math.min(maxWatches, MAX_WATCHES) - this.countWatches();
      if (room <= 0) return;
      const waiting = this.sql.exec("SELECT refusal FROM github_refused ORDER BY since, rowid LIMIT ?", room).toArray() as { refusal: string }[];
      for (const { refusal } of waiting) this.track({ ref: (JSON.parse(refusal) as Refusal).ref });
    });
  }

  /** Forgets every watch of an installation, or only those of `repoIds` (docs/issues/076). Returns how many. */
  forgetInstallation(installationId: number, repoIds?: number[]): number {
    return this.storage.transactionSync(() => {
      const only = repoIds && new Set(repoIds);
      const of = (table: string, column: string) =>
        (
          this.sql.exec(`SELECT repo_id, number FROM ${table} WHERE json_extract(${column}, '$.ref.installationId') = ?`, installationId).toArray() as { repo_id: number; number: number }[]
        ).filter((r) => !only || only.has(r.repo_id));
      const rows = of("github_pulls", "watch");
      for (const r of rows) this.remove(r.repo_id, r.number);
      for (const r of of("github_refused", "refusal")) this.sql.exec("DELETE FROM github_refused WHERE repo_id = ? AND number = ?", r.repo_id, r.number);
      return rows.length;
    });
  }

  /**
   * Compares the pull requests GitHub lists as open in one repository with the watches, to recover deliveries
   * that were lost (docs/issues/076): one not watched is tracked, and one that differs, or is no longer listed,
   * is made due to be fetched again. The list itself decides nothing (issue 057): no watch is removed and no check
   * is posted because of it, and a failing watch keeps its count. Never evicts a watch to make room: a pull request
   * that does not fit is due a failing run (issue 116), on the head GitHub gives when asked for it.
   */
  resync({ repo, pulls, complete, detailsUrl }: ResyncRequest, maxWatches?: number): ResyncResult {
    const limit = Math.min(maxWatches ?? MAX_WATCHES, MAX_WATCHES);
    return this.storage.transactionSync(() => {
      const result: ResyncResult = { tracked: 0, refreshed: 0, skipped: 0 };
      const listed = new Set<number>();
      for (const facts of pulls) {
        listed.add(facts.number);
        const ref: PullRef = { ...repo, number: facts.number };
        const row = this.read(repo.repoId, facts.number);
        if (!row) {
          // At the tenant's limit (docs/issues/072) it is refused, as from a webhook. Nothing makes room for a list.
          if (this.countWatches() >= limit) {
            this.refuse(ref, { headSha: facts.headSha, detailsUrl, limit: maxWatches, listed: true });
            result.skipped++;
            continue;
          }
          this.track({ ref, detailsUrl });
          result.tracked++;
          continue;
        }
        const { ref: was, facts: known } = row.watch;
        const moved = was.installationId !== ref.installationId || was.repo !== ref.repo;
        // Without facts it is due to be fetched already.
        if (moved || (known && !sameFacts(known, facts))) {
          this.refetch(row, ref);
          result.refreshed++;
        }
      }
      if (complete) {
        const rows = this.sql.exec("SELECT number FROM github_pulls WHERE repo_id = ?", repo.repoId).toArray() as { number: number }[];
        for (const { number } of rows) {
          const row = listed.has(number) ? undefined : this.read(repo.repoId, number);
          if (!row?.watch.facts) continue;
          this.refetch(row, row.watch.ref);
          result.refreshed++;
        }
        const refused = this.sql.exec("SELECT number FROM github_refused WHERE repo_id = ?", repo.repoId).toArray() as { number: number }[];
        for (const { number } of refused) {
          if (!listed.has(number)) this.recheckRefused("repo_id = ? AND number = ?", repo.repoId, number); // probably closed: GitHub is asked
        }
      }
      return result;
    });
  }

  /** Makes a watch due now and drops what is known of its pull request, so the next sync asks GitHub. */
  private refetch(row: Row, ref: PullRef): void {
    this.write(ref.repoId, ref.number, { ...row.watch, ref, facts: undefined, declared: declaredBy(row.watch), files: undefined }, this.now());
    // A sync already under way must not mark it settled with what it read before.
    this.sql.exec("UPDATE github_pulls SET mark = mark + 1 WHERE repo_id = ? AND number = ?", ref.repoId, ref.number);
  }

  /**
   * The workspace's storage was put back to an earlier moment (docs/issues/078), so what the watches say was posted
   * may not be what GitHub shows. Every pull request is due to be fetched and its check posted again, whatever is
   * decided, and one that cannot be is treated as a pass that must be replaced (issue 057), so no newer pass stands.
   */
  restored(): void {
    for (const { repo_id, number } of this.sql.exec("SELECT repo_id, number FROM github_pulls").toArray() as { repo_id: number; number: number }[]) {
      const row = this.read(repo_id, number)!;
      const posted = row.watch.posted && { ...row.watch.posted, conclusion: undefined, verdict: undefined };
      this.refetch({ ...row, watch: { ...row.watch, posted, force: true, alerted: undefined } }, row.watch.ref);
    }
    if (this.anyWatch()) this.setCursor(ledgerTail(this.engine, 0).maxSeq);
    this.recheckRefused("TRUE");
  }

  // ----- Refused at the watch limit (docs/issues/116) -----
  //
  // Nothing re-checks a pull request without a watch, so whatever run its head commit has would stand: a pass from
  // before it was closed, or from before its watch was dropped. A failing run replaces it, from the alarm, and is
  // retried until GitHub confirms it. A row holds no files and follows no lease. It stays while the pull request is
  // refused, so later deliveries and resyncs that name the same commit cost no further call.

  /**
   * Makes a refused pull request due a failing run, unless one is on `headSha` already. A resync's list is a hint
   * (issue 057), so for a `listed` one GitHub is asked for the head before anything is posted, and a retry keeps its time.
   */
  private refuse(ref: PullRef, req: { headSha?: string; detailsUrl?: string; limit?: number; listed?: boolean }): void {
    const row = this.readRefused(ref.repoId, ref.number);
    const sameHead = row !== undefined && req.headSha !== undefined && row.sha === req.headSha;
    const told = sameHead && row.dueAt === null;
    if (!row && !this.roomToRefuse()) {
      // The next resync finds it again. Its last run stands until then.
      console.error("github: too many refused pull requests wait for a failing check; one was not recorded", { repoId: ref.repoId, pr: ref.number, limit: MAX_REFUSED });
      return;
    }
    const refusal: Refusal = {
      ref,
      detailsUrl: req.detailsUrl ?? row?.refusal.detailsUrl,
      limit: req.limit,
      failures: req.listed ? (row?.refusal.failures ?? 0) : 0,
    };
    const sha = req.listed && !sameHead ? null : (req.headSha ?? null);
    const dueAt = told ? null : req.listed ? (row?.dueAt ?? this.now()) : this.now();
    this.sql.exec(
      `INSERT INTO github_refused (repo_id, number, refusal, sha, due_at, mark, since) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_id, number) DO UPDATE SET refusal = excluded.refusal, sha = excluded.sha, due_at = excluded.due_at, mark = excluded.mark`,
      ref.repoId, ref.number, JSON.stringify(refusal), sha, dueAt, crypto.randomUUID(), this.now(),
    );
  }

  /** At MAX_REFUSED rows, the oldest whose failing run is posted is dropped: that run stays on GitHub. False if all are still waiting. */
  private roomToRefuse(): boolean {
    const { n } = this.sql.exec("SELECT COUNT(*) AS n FROM github_refused").one() as { n: number };
    if (Number(n) < MAX_REFUSED) return true;
    return this.sql.exec("DELETE FROM github_refused WHERE rowid = (SELECT rowid FROM github_refused WHERE due_at IS NULL ORDER BY since, rowid LIMIT 1) RETURNING number").toArray().length > 0;
  }

  /** Makes the matching refused pull requests due again, on the head GitHub gives. One waiting out a backoff keeps its time. */
  private recheckRefused(where: string, ...args: (string | number)[]): void {
    this.sql.exec(`UPDATE github_refused SET sha = NULL, due_at = COALESCE(due_at, ?), mark = ? WHERE ${where}`, this.now(), crypto.randomUUID(), ...args);
  }

  /** A refused pull request closed. A watched one on the same commit shows the failing run too, so it posts its own answer again. */
  private closeRefused(repoId: number, number: number): void {
    const gone = this.sql.exec("DELETE FROM github_refused WHERE repo_id = ? AND number = ? RETURNING sha", repoId, number).toArray()[0] as { sha: string | null } | undefined;
    if (!gone?.sha) return;
    this.sql.exec(
      "UPDATE github_pulls SET watch = json_set(watch, '$.force', json('true')), mark = mark + 1, due_at = COALESCE(due_at, ?) WHERE json_extract(watch, '$.facts.headSha') = ?",
      this.now(), gone.sha,
    );
  }

  /** The refused pull requests to post for now: those due, as far as the pace allows. */
  private dueRefused(): { repo_id: number; number: number }[] {
    const now = this.now();
    const allowed = Math.floor((now + REFUSED_BURST * REFUSED_SPACING_MS - Math.max(now, this.meta("refused_paced"))) / REFUSED_SPACING_MS);
    if (allowed <= 0) return [];
    return this.sql.exec("SELECT repo_id, number FROM github_refused WHERE due_at <= ? ORDER BY due_at, rowid LIMIT ?", now, allowed).toArray() as { repo_id: number; number: number }[];
  }

  /** Posts the failing run for one refused pull request. False if GitHub failed: the row is due again after a backoff. */
  private async postRefused(repoId: number, number: number, client: GitHubClient, tokens: Map<string, Promise<string>>): Promise<boolean> {
    const row = this.readRefused(repoId, number);
    if (!row) return true;
    const { ref, detailsUrl, limit, failures } = row.refusal;
    // Unless it was closed, watched or asked for again meanwhile.
    const settle = (sha: string | null, n: number, dueAt: number | null) =>
      this.sql.exec(
        "UPDATE github_refused SET refusal = ?, sha = ?, due_at = ? WHERE repo_id = ? AND number = ? AND mark = ?",
        JSON.stringify({ ...row.refusal, failures: n }), sha, dueAt, repoId, number, row.mark,
      );
    this.setMeta("refused_paced", Math.max(this.now(), this.meta("refused_paced")) + REFUSED_SPACING_MS);
    let sha = row.sha;
    try {
      const auth = await this.tokenFor(ref, client, tokens);
      if (sha === null) {
        const facts = pullFacts(await client.getPull(auth, ref.repo, number));
        if (facts.state !== "open") {
          this.storage.transactionSync(() => {
            if (this.readRefused(repoId, number)?.mark === row.mark) this.closeRefused(repoId, number);
          });
          return true;
        }
        sha = facts.headSha;
      }
      const rendered = renderRefused(ref.workspace, MAX_WATCHES, limit);
      await client.createCheckRun(auth, ref.repo, {
        name: CHECK_NAME,
        head_sha: sha,
        status: "completed",
        conclusion: rendered.conclusion,
        details_url: detailsUrl,
        external_id: ref.workspace,
        output: { title: rendered.title, summary: rendered.summary },
      });
      settle(sha, 0, null);
      return true;
    } catch (err) {
      console.error("github: posting a failing check on a refused pull request failed", { repoId, pr: number, failures: failures + 1, ...errorFields(err) });
      // GitHub does not know the commit: ask for the head next time.
      const unknown = err instanceof GitHubApiError && (err.status === 404 || err.status === 422);
      settle(unknown ? null : sha, failures + 1, this.now() + backoff(failures + 1));
      return false;
    }
  }

  // ----- Lease changes -----

  /**
   * Reads the ledger since the last call and makes due every watch with a changed file
   * under a path key whose lease was granted, released, expired or taken over. Call after
   * every engine commit. Costs one indexed lookup when nothing is watched.
   */
  noteCommits(): void {
    if (!this.anyWatch()) return;
    const events = this.readSince(this.cursor());
    if (events.length === 0) return;
    this.setCursor(events[events.length - 1].seq ?? this.cursor());

    // A settings change (path case, merge gate) or a workspace escalation (issue 017) can change every answer.
    if (events.some((e) => e.event === "settings_changed" || ESCALATION_EVENTS.has(e.event))) {
      this.sql.exec("UPDATE github_pulls SET mark = mark + 1, due_at = COALESCE(due_at, ?)", this.now());
      return;
    }
    const shas = new Set<string>();
    for (const e of events) {
      const m = e.event === "gate_result" ? e.detail?.match(GATE_SHA) : null;
      if (m) shas.add(m[1]);
    }
    for (const sha of shas) {
      // Watches without facts have none to compare; they are due already (a re-run request).
      this.sql.exec(
        "UPDATE github_pulls SET mark = mark + 1, due_at = COALESCE(due_at, ?) WHERE json_extract(watch, '$.facts.headSha') = ?",
        this.now(), sha,
      );
    }

    const keys = new Set(events.filter((e) => LEASE_EVENTS.has(e.event) && e.key && isPathKey(e.key)).map((e) => e.key!));
    if (keys.size === 0) return;
    const affected = new Map<string, [number, number]>();
    type FileRow = { repo_id: number; number: number; path: string };
    let all: FileRow[] | undefined;
    const allRows = () => (all ??= this.sql.exec("SELECT repo_id, number, path FROM github_pull_files").toArray() as FileRow[]);
    for (const key of keys) {
      const { covers, range } = this.keyFiles(key);
      const rows = range
        ? (this.sql.exec("SELECT repo_id, number, path FROM github_pull_files WHERE path = ? OR (path >= ? AND path < ?)", ...range).toArray() as FileRow[])
        : allRows();
      for (const r of rows) {
        const id = `${r.repo_id}#${r.number}`;
        if (affected.has(id)) continue;
        if (covers(r.path)) affected.set(id, [r.repo_id, r.number]);
      }
    }
    for (const [repoId, number] of affected.values()) {
      // Bump the mark so a flush already posting for this watch does not mark it settled.
      // A watch waiting out a backoff keeps its retry time.
      this.sql.exec(
        "UPDATE github_pulls SET mark = mark + 1, due_at = COALESCE(due_at, ?) WHERE repo_id = ? AND number = ?",
        this.now(), repoId, number,
      );
    }
  }

  /** Makes every watch due: the history its answer comes from was built, or cut to its limit (docs/issues/129). */
  recheckAll(): void {
    this.sql.exec("UPDATE github_pulls SET mark = mark + 1, due_at = COALESCE(due_at, ?)", this.now());
  }

  /** What the watched pull requests need of the token history (docs/issues/129), for retention. */
  watchedChanges(): WatchedChanges {
    const fences: WatchedChanges["fences"] = [];
    const pulls = new Map<string, { repo_id: number; number: number }[]>();
    for (const r of this.sql.exec("SELECT repo_id, number, watch FROM github_pulls").toArray() as { repo_id: number; number: number; watch: string }[]) {
      const declared = declaredBy(JSON.parse(r.watch) as Watch);
      if (!declared) continue;
      const { agentId } = declared;
      for (const f of declared.fences) fences.push({ agentId, fencingToken: f.fencingToken });
      pulls.set(agentId, [...(pulls.get(agentId) ?? []), { repo_id: r.repo_id, number: r.number }]);
    }
    const covers = (agentId: string, key: string): boolean => {
      const own = pulls.get(agentId);
      if (!own) return false;
      const { covers: covered, range } = this.keyFiles(key);
      return own.some(({ repo_id, number }) => {
        const rows = range
          ? this.sql.exec("SELECT path FROM github_pull_files WHERE repo_id = ? AND number = ? AND (path = ? OR (path >= ? AND path < ?))", repo_id, number, ...range)
          : this.sql.exec("SELECT path FROM github_pull_files WHERE repo_id = ? AND number = ?", repo_id, number);
        return (rows.toArray() as { path: string }[]).some((r) => covered(r.path));
      });
    };
    return { fences, covers };
  }

  /**
   * Which stored files a path key covers, with the normalization the engine uses (issue 037). Stored paths are NFC, so in a
   * case-sensitive workspace only files under the key's literal prefix can be covered: `range` bounds them ('/' + 1 is '0').
   * Case-folded names need every row.
   */
  private keyFiles(key: string): { covers: (path: string) => boolean; range?: [string, string, string] } {
    const opts = this.engine.pathOptions();
    const parsed = parsePathKey(key, opts);
    const pattern: PathPattern = parsed.ok ? parsed.pattern : ALL_PATHS;
    const prefix = pattern.literalPrefix.join("/");
    const covers = (path: string) => {
      const file = parseFilePath(path, opts);
      return file.ok && coversPath(pattern, file.segments);
    };
    return prefix === "" || opts.case === "insensitive" ? { covers } : { covers, range: [prefix, `${prefix}/`, `${prefix}0`] };
  }

  /** When the next watch or refused pull request is due, for the object's alarm. */
  nextDueAt(): number | undefined {
    const first = (table: string) => (this.sql.exec(`SELECT MIN(due_at) AS due FROM ${table} WHERE due_at IS NOT NULL`).one() as { due: number | null }).due;
    const watch = first("github_pulls") ?? undefined;
    const refused = first("github_refused");
    if (refused === null) return watch;
    const paced = Math.max(refused, this.meta("refused_paced") - (REFUSED_BURST - 1) * REFUSED_SPACING_MS);
    return watch === undefined ? paced : Math.min(watch, paced);
  }

  // ----- Posting (from the alarm) -----

  /** Syncs the watches that are due, then posts for refused pull requests. Never throws: failures are retried with backoff. */
  async flush(): Promise<void> {
    const due = (
      this.sql.exec(
        "SELECT repo_id, number FROM github_pulls WHERE due_at IS NOT NULL AND due_at <= ? ORDER BY due_at LIMIT ?",
        this.now(), BATCH,
      ).toArray() as { repo_id: number; number: number }[]
    ).map((r) => [r.repo_id, r.number] as const);
    const refused = this.dueRefused();
    if (due.length === 0 && refused.length === 0) return;

    if (!this.configured) {
      console.error("github: GITHUB_APP_ID or GITHUB_APP_PRIVATE_KEY is not set; dropping pending merge checks.");
      this.sql.exec("UPDATE github_pulls SET due_at = NULL");
      this.sql.exec("DELETE FROM github_refused WHERE due_at IS NOT NULL"); // a resync finds them again
      return;
    }
    const client = new GitHubClient({
      appId: this.env.GITHUB_APP_ID!.trim(),
      privateKey: this.env.GITHUB_APP_PRIVATE_KEY!,
      apiUrl: this.env.GITHUB_API_URL,
      fetch: this.deps.fetch,
      now: this.now,
    });
    const tokens = new Map<string, Promise<string>>();
    for (const [repoId, number] of due) {
      const row = this.read(repoId, number);
      if (row) await this.sync(row, client, tokens);
    }
    await this.alertStuck(due);
    // After the watches, so theirs come first and a pass one of them just posted on a refused commit is replaced.
    for (const { repo_id, number } of refused) {
      if (!(await this.postRefused(repo_id, number, client, tokens))) break; // GitHub is failing: the rest wait for the next run
    }
  }

  /**
   * Alerts once for each run of MAX_FAILURES failures (docs/issues/076), with one message for all the pull requests
   * that got there in this flush. A watch counts as alerted once the message is delivered (or there is nowhere to
   * send it), so one the webhook did not take is repeated at the next retry.
   */
  private async alertStuck(synced: (readonly [number, number])[]): Promise<void> {
    const stuck = synced.flatMap(([repoId, number]) => {
      const watch = this.read(repoId, number)?.watch;
      return watch && watch.failures >= MAX_FAILURES && !watch.alerted ? [watch] : [];
    });
    if (stuck.length === 0) return;
    const workspace = this.workspaceName ?? stuck[0].ref.workspace;
    const named = stuck.slice(0, MAX_NAMED).map((w) => `${w.ref.repo}#${w.ref.number}`).join(", ");
    const more = stuck.length > MAX_NAMED ? ` and ${stuck.length - MAX_NAMED} more` : "";
    opsEvent("merge_check_stuck", { installation: stuck[0].ref.installationId, repoId: stuck[0].ref.repoId, pulls: stuck.length, failures: MAX_FAILURES });
    const text = `Agent Lock Manager: the merge check failed to update ${MAX_FAILURES} times in a row in workspace ${workspace} for ${named}${more}. It keeps retrying every ${MAX_BACKOFF_MS / 60_000} minutes. See the Worker's logs for the GitHub errors.`;
    if (this.env.ALERT_WEBHOOK_URL && !(await sendAlert(this.env, text))) return;
    this.storage.transactionSync(() => {
      for (const { ref } of stuck) {
        const row = this.read(ref.repoId, ref.number);
        if (row && row.watch.failures > 0) this.write(ref.repoId, ref.number, { ...row.watch, alerted: true }, row.dueAt);
      }
    });
  }

  private async sync(row: Row, client: GitHubClient, tokens: Map<string, Promise<string>>): Promise<void> {
    const w = row.watch;
    const { ref } = w;
    /** A check run was sent and its answer has not been stored: GitHub may show that run without our knowing. */
    let unrecorded = false;
    /** The head commit, as far as it is known. */
    let head = w.facts?.headSha;
    try {
      const auth = await this.tokenFor(ref, client, tokens);

      const facts = w.facts ?? pullFacts(await client.getPull(auth, ref.repo, ref.number));
      if (facts.state !== "open") {
        this.storage.transactionSync(() => {
          if (this.latest(w)?.mark === row.mark) this.remove(ref.repoId, ref.number);
        });
        return;
      }
      head = facts.headSha;

      let files = w.files;
      let listed: string[] | undefined;
      if (!files || files.sha !== facts.headSha) {
        const raw = await client.listPullFiles(auth, ref.repo, ref.number);
        listed = changedPaths(raw);
        const complete = facts.changedFiles !== undefined ? raw.length >= facts.changedFiles : raw.length < MAX_LISTED_FILES;
        files = { sha: facts.headSha, count: listed.length, complete };
      }
      const paths = listed ?? this.readPaths(ref.repoId, ref.number);
      if (listed) {
        // Stored before the decision, with no await between them (issue 107): noteCommits finds a
        // watch by its stored files and commit, so a claim or gate result that lands while the run
        // is being posted makes it due again. If the mark moved meanwhile, it is due again already.
        const known = files;
        this.storage.transactionSync(() => {
          const current = this.latest(w);
          if (current?.mark !== row.mark) return;
          this.write(ref.repoId, ref.number, { ...current.watch, facts, files: known }, current.dueAt);
          this.replacePaths(ref.repoId, ref.number, paths);
        });
      }

      // The engine decides, synchronously, on the state as it is now.
      let outcome: Parameters<typeof renderCheck>[0]["outcome"];
      try {
        outcome = {
          result: this.engine.checkChange({
            agentId: agentIdOf(facts),
            identity: facts.author ? { provider: "github", login: facts.author } : undefined,
            paths,
            fences: facts.fences,
            headSha: facts.headSha,
          }),
        };
      } catch (err) {
        outcome = { error: (err as Error).message };
      }
      const rendered = renderCheck({
        workspace: ref.workspace,
        facts,
        files: { count: files.count, complete: files.complete },
        outcome,
        liveLeases: this.engine.state().leases.length,
      });
      const digest = await sha256Hex(JSON.stringify(rendered.decision));
      if (!this.latest(w)) return; // closed meanwhile: a newer watch, if there is one, is due and posts its own answer

      const verdict = mergeVerdict("result" in outcome ? outcome.result : undefined);

      let posted = w.posted;
      /** Set when this run is the commit's first verdict, or a different one: it goes in the ledger. */
      let changed: MergeVerdict | undefined;
      if (w.force || !posted || posted.sha !== facts.headSha || posted.digest !== digest) {
        unrecorded = true;
        // A check run belongs to the commit, so a pass here would also show on a refused pull request at this commit.
        if (rendered.conclusion === "success") {
          this.sql.exec("UPDATE github_refused SET due_at = ?, mark = ? WHERE sha = ? AND due_at IS NULL", this.now(), crypto.randomUUID(), facts.headSha);
        }
        const run = await client.createCheckRun(auth, ref.repo, {
          name: CHECK_NAME,
          head_sha: facts.headSha,
          status: "completed",
          conclusion: rendered.conclusion,
          details_url: w.detailsUrl,
          external_id: ref.workspace,
          output: { title: rendered.title, summary: rendered.summary },
        });
        if (posted?.sha !== facts.headSha || posted.verdict !== verdict) changed = verdict;
        posted = { sha: facts.headSha, digest, checkRunId: run.id, conclusion: rendered.conclusion, verdict };
      }

      this.storage.transactionSync(() => {
        const current = this.latest(w);
        // Over: closed meanwhile, or the workspace was deleted (issue 071), and nothing may be written into that. A newer
        // watch (issue 117) starts due and posts whatever it decides, so it replaces this run and needs nothing from here.
        if (!current) return;
        // With the watch's new state, so a verdict is recorded once.
        if (changed) {
          const result = "result" in outcome ? outcome.result : undefined;
          this.engine.recordMergeCheck({
            sha: facts.headSha,
            pr: ref.number,
            verdict: changed,
            agentId: result?.actor.status === "recognised" ? result.actor.agentId : undefined,
            blocking: result?.blocking.length ?? 0,
          });
        }
        if (current.mark === row.mark) {
          this.write(ref.repoId, ref.number, { ...w, facts, files, posted, force: false, failures: 0, alerted: undefined }, null);
        } else {
          // Something changed while posting: it stays due and is checked again. Record what GitHub now shows.
          this.write(ref.repoId, ref.number, { ...current.watch, posted, failures: 0, alerted: undefined }, current.dueAt ?? this.now());
        }
      });
    } catch (err) {
      console.error("github: a merge check failed", { repoId: ref.repoId, pr: ref.number, ...errorFields(err) });
      if (!this.latest(w)) return; // not a newer watch's failure, and no reason for it to wait
      const failures = w.failures + 1;
      // Issue 057: a watch is never given up, so the check catches up once GitHub answers again.
      // Until then a passing run may no longer be true, so replace it with a failing one if GitHub
      // takes that (the failure may have been elsewhere, such as listing files). Best effort. Unless
      // the last run on the head commit is known to be a failing one: it may have a pass from an earlier watch (issue 117).
      let unverified: Watch["posted"];
      if (failures >= MAX_FAILURES) {
        console.error("github: a merge check keeps failing; retrying at the longest interval", { repoId: ref.repoId, pr: ref.number, failures });
        const sha = head ?? w.posted?.sha;
        if (sha !== undefined && !(w.posted?.sha === sha && w.posted.conclusion === "failure")) unverified = await this.postUnverified(w, sha, client, tokens, failures);
      }
      this.storage.transactionSync(() => {
        const current = this.latest(w);
        if (!current) return;
        const n = current.watch.failures + 1;
        const retryAt = this.now() + backoff(n);
        // `posted` may then not be what GitHub shows, so the retry posts whatever it decides (issue 107). The answer can
        // also arrive and not be stored: a workspace stopped for a restore records no verdict (issue 078).
        const force = current.watch.force || unrecorded;
        this.write(ref.repoId, ref.number, { ...current.watch, force, failures: n, posted: unverified ?? current.watch.posted }, retryAt);
      });
    }
  }

  /** One installation token per installation and repository for each flush. */
  private tokenFor(ref: PullRef, client: GitHubClient, tokens: Map<string, Promise<string>>): Promise<string> {
    const key = `${ref.installationId}:${ref.repoId}`;
    let token = tokens.get(key);
    if (!token) {
      token = client.installationToken(ref.installationId, ref.repoId);
      tokens.set(key, token);
    }
    return token;
  }

  /** Posts a failing run on `sha`, over a pass that could not be kept current (issue 057). Undefined if GitHub refused it too. */
  private async postUnverified(w: Watch, sha: string, client: GitHubClient, tokens: Map<string, Promise<string>>, failures: number): Promise<Watch["posted"]> {
    const { ref } = w;
    try {
      const rendered = renderUnverified(ref.workspace, failures);
      const run = await client.createCheckRun(await this.tokenFor(ref, client, tokens), ref.repo, {
        name: CHECK_NAME,
        head_sha: sha,
        status: "completed",
        conclusion: rendered.conclusion,
        details_url: w.detailsUrl,
        external_id: ref.workspace,
        output: { title: rendered.title, summary: rendered.summary },
      });
      return { sha, digest: UNVERIFIED, checkRunId: run.id, conclusion: rendered.conclusion, verdict: w.posted?.sha === sha ? w.posted.verdict : undefined };
    } catch (err) {
      console.error("github: could not mark a pull request unverified", { repoId: ref.repoId, pr: ref.number, ...errorFields(err) });
      return undefined;
    }
  }

  // ----- Storage -----

  private read(repoId: number, number: number): Row | undefined {
    const r = this.sql.exec("SELECT watch, mark, due_at FROM github_pulls WHERE repo_id = ? AND number = ?", repoId, number).toArray()[0] as
      | { watch: string; mark: number; due_at: number | null }
      | undefined;
    return r ? { watch: JSON.parse(r.watch) as Watch, mark: r.mark, dueAt: r.due_at } : undefined;
  }

  /** The row of the watch `w` as it is now. Undefined once that watch is over, also if the pull request has a newer one (issue 117). */
  private latest(w: Watch): Row | undefined {
    const row = this.read(w.ref.repoId, w.ref.number);
    return row?.watch.id === w.id ? row : undefined;
  }

  private readRefused(repoId: number, number: number): RefusedRow | undefined {
    const r = this.sql.exec("SELECT refusal, sha, mark, due_at FROM github_refused WHERE repo_id = ? AND number = ?", repoId, number).toArray()[0] as
      | { refusal: string; sha: string | null; mark: string; due_at: number | null }
      | undefined;
    return r && { refusal: JSON.parse(r.refusal) as Refusal, sha: r.sha, mark: r.mark, dueAt: r.due_at };
  }

  /** Rewrites a watch's data and due time, leaving its mark alone. */
  private write(repoId: number, number: number, watch: Watch, dueAt: number | null): void {
    this.sql.exec("UPDATE github_pulls SET watch = ?, due_at = ? WHERE repo_id = ? AND number = ?", JSON.stringify(watch), dueAt, repoId, number);
  }

  private remove(repoId: number, number: number): void {
    this.sql.exec("DELETE FROM github_pulls WHERE repo_id = ? AND number = ?", repoId, number);
    this.sql.exec("DELETE FROM github_pull_files WHERE repo_id = ? AND number = ?", repoId, number);
  }

  private readPaths(repoId: number, number: number): string[] {
    return (this.sql.exec("SELECT path FROM github_pull_files WHERE repo_id = ? AND number = ? ORDER BY rowid", repoId, number).toArray() as { path: string }[]).map((r) => r.path);
  }

  private replacePaths(repoId: number, number: number, paths: string[]): void {
    this.sql.exec("DELETE FROM github_pull_files WHERE repo_id = ? AND number = ?", repoId, number);
    // NFC, so lease changes can find them by prefix (see normalizeStoredPaths). Case is kept.
    for (const p of paths) this.sql.exec("INSERT OR IGNORE INTO github_pull_files (repo_id, number, path) VALUES (?, ?, ?)", repoId, number, canonicalPath(p));
  }

  private anyWatch(): boolean {
    return this.sql.exec("SELECT 1 FROM github_pulls LIMIT 1").toArray().length > 0;
  }

  private countWatches(): number {
    return Number((this.sql.exec("SELECT COUNT(*) AS n FROM github_pulls").toArray()[0] as { n: number }).n);
  }

  private evictForRoom(): void {
    const count = this.countWatches();
    if (count < MAX_WATCHES) return;
    const oldest = this.sql.exec("SELECT repo_id, number FROM github_pulls ORDER BY updated_at LIMIT ?", count - MAX_WATCHES + 1).toArray() as { repo_id: number; number: number }[];
    for (const r of oldest) {
      console.warn("github: too many pull requests watched; dropping the least recently requested", { repoId: r.repo_id, pr: r.number, limit: MAX_WATCHES });
      const { watch } = this.read(r.repo_id, r.number)!;
      this.remove(r.repo_id, r.number);
      this.refuse(watch.ref, { headSha: watch.facts?.headSha, detailsUrl: watch.detailsUrl }); // its check no longer follows the leases (issue 116)
    }
  }

  /**
   * The lowest ledger seq the watcher has not read yet, or undefined if nothing is watched.
   * Retention must not delete rows from here on (docs/issues/020).
   */
  unreadFrom(): number | undefined {
    return this.anyWatch() ? this.cursor() + 1 : undefined;
  }

  /** The head commits of the pull requests being watched. Retention keeps their `gate_result` rows (docs/issues/020). */
  watchedHeadShas(): Set<string> {
    const rows = this.sql.exec("SELECT DISTINCT json_extract(watch, '$.facts.headSha') AS sha FROM github_pulls").toArray() as { sha: string | null }[];
    return new Set(rows.flatMap((r) => (typeof r.sha === "string" ? [r.sha] : [])));
  }

  private cursor(): number {
    return this.meta("cursor");
  }

  private setCursor(seq: number): void {
    this.setMeta("cursor", seq);
  }

  /** A number in github_meta, 0 when unset: `cursor`, or `refused_paced`, the time up to which failing runs for refused pull requests are paid for. */
  private meta(name: string): number {
    const r = this.sql.exec("SELECT value FROM github_meta WHERE name = ?", name).toArray()[0] as { value: number } | undefined;
    return r ? Number(r.value) : 0;
  }

  private setMeta(name: string, value: number): void {
    this.sql.exec("INSERT INTO github_meta (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", name, value);
  }

  private readSince(since: number): LedgerEvent[] {
    const out: LedgerEvent[] = [];
    for (let cursor = since; ; ) {
      const batch = this.engine.ledger(cursor, READ_BATCH);
      out.push(...batch);
      if (batch.length < READ_BATCH) return out;
      cursor = batch[batch.length - 1].seq ?? cursor;
    }
  }
}
