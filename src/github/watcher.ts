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
//  - Each time a commit's verdict changes (passed, blocked by leases, failed) the posting also
//    writes one `merge_check` ledger row, for the pilot metrics (issue 087).
//
// The rules are the engine's. This module only stores, schedules and posts. GitHub
// credentials are read from the environment for each flush and are never stored.

import type { CoordinationEngine } from "../core/engine";
import { mergeVerdict, type MergeVerdict } from "../core/metrics";
import { ALL_PATHS, canonicalPath, coversPath, isPathKey, parseFilePath, parsePathKey, type PathPattern } from "../core/paths";
import type { LedgerEvent } from "../core/types";
import { ledgerTail } from "../dashboard/live";
import { sendAlert } from "../ops/canary";
import { errorFields, opsEvent } from "../ops/events";
import { GitHubClient, MAX_LISTED_FILES, type FetchLike } from "./api";
import { CHECK_NAME, changedPaths, pullFacts, type PullFacts, type PullRef } from "./mapping";
import { renderCheck, renderUnverified } from "./report";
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
  ref: PullRef;
  facts?: PullFacts;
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

interface Row {
  watch: Watch;
  mark: number;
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
  "CREATE TABLE IF NOT EXISTS github_meta (name TEXT PRIMARY KEY, value INTEGER NOT NULL)",
];

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function agentIdOf(facts: PullFacts): string | undefined {
  return facts.agent.source === "branch" || facts.agent.source === "trailer" ? facts.agent.agentId : undefined;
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
   * pull request not watched yet is refused at the limit: false, and nothing changes. Without it, the least recently
   * requested one makes room.
   */
  track(req: TrackRequest, maxWatches?: number): boolean {
    const { repoId, number } = req.ref;
    return this.storage.transactionSync(() => {
      const current = this.read(repoId, number);
      if (!current) {
        if (maxWatches !== undefined && this.countWatches() >= maxWatches) return false;
        if (!this.anyWatch()) this.setCursor(ledgerTail(this.engine, 0).maxSeq);
        this.evictForRoom();
      }
      const watch: Watch = {
        ref: req.ref,
        facts: req.facts,
        // Listed again on every request: the base branch, and so the diff, may have changed.
        files: undefined,
        detailsUrl: req.detailsUrl ?? current?.watch.detailsUrl,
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

  /** Stops watching a pull request (it was closed). */
  forget(repoId: number, number: number): void {
    this.storage.transactionSync(() => this.remove(repoId, number));
  }

  /** Forgets every watch of an installation, or only those of `repoIds` (docs/issues/076). Returns how many. */
  forgetInstallation(installationId: number, repoIds?: number[]): number {
    return this.storage.transactionSync(() => {
      const only = repoIds && new Set(repoIds);
      const rows = (
        this.sql.exec("SELECT repo_id, number FROM github_pulls WHERE json_extract(watch, '$.ref.installationId') = ?", installationId).toArray() as { repo_id: number; number: number }[]
      ).filter((r) => !only || only.has(r.repo_id));
      for (const r of rows) this.remove(r.repo_id, r.number);
      return rows.length;
    });
  }

  /**
   * Compares the pull requests GitHub lists as open in one repository with the watches, to recover deliveries
   * that were lost (docs/issues/076): one not watched is tracked, and one that differs, or is no longer listed,
   * is made due to be fetched again. The list itself decides nothing (issue 057): no watch is removed and no check
   * is posted because of it, and a failing watch keeps its count. Never evicts a watch to make room.
   */
  resync({ repo, pulls, complete, detailsUrl }: ResyncRequest, maxWatches: number = MAX_WATCHES): ResyncResult {
    return this.storage.transactionSync(() => {
      const result: ResyncResult = { tracked: 0, refreshed: 0, skipped: 0 };
      const listed = new Set<number>();
      for (const facts of pulls) {
        listed.add(facts.number);
        const ref: PullRef = { ...repo, number: facts.number };
        const row = this.read(repo.repoId, facts.number);
        if (!row) {
          // At the tenant's limit (docs/issues/072) it is refused, as from a webhook. Nothing makes room for a list.
          if (this.countWatches() >= MAX_WATCHES || !this.track({ ref, detailsUrl }, maxWatches)) {
            result.skipped++;
            continue;
          }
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
      }
      return result;
    });
  }

  /** Makes a watch due now and drops what is known of its pull request, so the next sync asks GitHub. */
  private refetch(row: Row, ref: PullRef): void {
    this.write(ref.repoId, ref.number, { ...row.watch, ref, facts: undefined, files: undefined }, this.now());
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
    // The same normalization the engine uses (issue 037), so a lease change finds every file it covers.
    const opts = this.engine.pathOptions();
    const insensitive = opts.case === "insensitive";
    type FileRow = { repo_id: number; number: number; path: string };
    let all: FileRow[] | undefined;
    const allRows = () => (all ??= this.sql.exec("SELECT repo_id, number, path FROM github_pull_files").toArray() as FileRow[]);
    for (const key of keys) {
      const parsed = parsePathKey(key, opts);
      const pattern: PathPattern = parsed.ok ? parsed.pattern : ALL_PATHS;
      const prefix = pattern.literalPrefix.join("/");
      // Stored paths are NFC, so in a case-sensitive workspace only files under the key's literal
      // prefix can be covered ('/' + 1 is '0'). Case-folded names need every row.
      const rows =
        prefix === "" || insensitive
          ? allRows()
          : (this.sql
              .exec("SELECT repo_id, number, path FROM github_pull_files WHERE path = ? OR (path >= ? AND path < ?)", prefix, `${prefix}/`, `${prefix}0`)
              .toArray() as FileRow[]);
      for (const r of rows) {
        const id = `${r.repo_id}#${r.number}`;
        if (affected.has(id)) continue;
        const file = parseFilePath(r.path, opts);
        if (file.ok && coversPath(pattern, file.segments)) affected.set(id, [r.repo_id, r.number]);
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

  /** When the next watch is due, for the object's alarm. */
  nextDueAt(): number | undefined {
    const row = this.sql.exec("SELECT MIN(due_at) AS due FROM github_pulls WHERE due_at IS NOT NULL").toArray()[0] as { due: number | null } | undefined;
    return row?.due ?? undefined;
  }

  // ----- Posting (from the alarm) -----

  /** Syncs the watches that are due. Never throws: failures are retried with backoff. */
  async flush(): Promise<void> {
    const due = (
      this.sql.exec(
        "SELECT repo_id, number FROM github_pulls WHERE due_at IS NOT NULL AND due_at <= ? ORDER BY due_at LIMIT ?",
        this.now(), BATCH,
      ).toArray() as { repo_id: number; number: number }[]
    ).map((r) => [r.repo_id, r.number] as const);
    if (due.length === 0) return;

    if (!this.configured) {
      console.error("github: GITHUB_APP_ID or GITHUB_APP_PRIVATE_KEY is not set; dropping pending merge checks.");
      this.sql.exec("UPDATE github_pulls SET due_at = NULL");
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
    try {
      const auth = await this.tokenFor(ref, client, tokens);

      const facts = w.facts ?? pullFacts(await client.getPull(auth, ref.repo, ref.number));
      if (facts.state !== "open") {
        this.storage.transactionSync(() => {
          if (this.read(ref.repoId, ref.number)?.mark === row.mark) this.remove(ref.repoId, ref.number);
        });
        return;
      }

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
          const current = this.read(ref.repoId, ref.number);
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

      const verdict = mergeVerdict("result" in outcome ? outcome.result : undefined);

      let posted = w.posted;
      /** Set when this run is the commit's first verdict, or a different one: it goes in the ledger. */
      let changed: MergeVerdict | undefined;
      if (w.force || !posted || posted.sha !== facts.headSha || posted.digest !== digest) {
        unrecorded = true;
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
        const current = this.read(ref.repoId, ref.number);
        // Gone: closed meanwhile, or the workspace was deleted (issue 071), and nothing may be written into that.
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
      const failures = w.failures + 1;
      // Issue 057: a watch is never given up, so the check catches up once GitHub answers again.
      // Until then a passing run may no longer be true, so replace it with a failing one if GitHub
      // takes that (the failure may have been elsewhere, such as listing files). Best effort.
      let unverified: Watch["posted"];
      if (failures >= MAX_FAILURES) {
        console.error("github: a merge check keeps failing; retrying at the longest interval", { repoId: ref.repoId, pr: ref.number, failures });
        if (w.posted && w.posted.conclusion !== "failure") unverified = await this.postUnverified(w, client, tokens, failures);
      }
      this.storage.transactionSync(() => {
        const current = this.read(ref.repoId, ref.number);
        if (!current) return;
        const n = current.watch.failures + 1;
        const retryAt = this.now() + Math.min(BASE_BACKOFF_MS * 2 ** (n - 1), MAX_BACKOFF_MS);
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

  /** Posts a failing run over a passing one the watch could not keep current (issue 057). Undefined if GitHub refused it too. */
  private async postUnverified(w: Watch, client: GitHubClient, tokens: Map<string, Promise<string>>, failures: number): Promise<Watch["posted"]> {
    const { ref, posted } = w;
    if (!posted) return undefined;
    try {
      const rendered = renderUnverified(ref.workspace, failures);
      const run = await client.createCheckRun(await this.tokenFor(ref, client, tokens), ref.repo, {
        name: CHECK_NAME,
        head_sha: posted.sha,
        status: "completed",
        conclusion: rendered.conclusion,
        details_url: w.detailsUrl,
        external_id: ref.workspace,
        output: { title: rendered.title, summary: rendered.summary },
      });
      return { sha: posted.sha, digest: UNVERIFIED, checkRunId: run.id, conclusion: rendered.conclusion, verdict: posted.verdict };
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
      this.remove(r.repo_id, r.number);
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
    const r = this.sql.exec("SELECT value FROM github_meta WHERE name = 'cursor'").toArray()[0] as { value: number } | undefined;
    return r ? Number(r.value) : 0;
  }

  private setCursor(seq: number): void {
    this.sql.exec("INSERT INTO github_meta (name, value) VALUES ('cursor', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value", seq);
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
