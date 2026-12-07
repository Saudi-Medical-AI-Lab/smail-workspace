import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type JobState = "queued" | "parsing" | "awaiting_confirm" | "awaiting_approval" | "merging" | "live" | "declined" | "failed" | "expired";
export interface Job {
  id: string; state: JobState; channel: string; thread_ts: string; requester: string; text: string;
  branch: string | null; slug: string | null; pr: number | null; summary: string | null; kind: "edit" | "undo";
  message_ts: string | null; created_at: number; error: string | null;
  ops: string | null; files: string | null; skill: string; // parsed operations and Slack file urls, kept while waiting for the user to confirm
}

const UPDATABLE = new Set(["state", "channel", "thread_ts", "requester", "text", "branch", "slug", "pr", "summary", "kind", "message_ts", "error", "ops", "files", "skill"]);

const auditHash = (prev: string, at: number, actor: string, action: string, job: string | null, detail: string | null) =>
  createHash("sha256").update(JSON.stringify([prev, at, actor, action, job, detail])).digest("hex");

export function openDb(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS seen_events (event_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, state TEXT NOT NULL, channel TEXT NOT NULL, thread_ts TEXT NOT NULL, requester TEXT NOT NULL,
      text TEXT NOT NULL, branch TEXT, slug TEXT, pr INTEGER, summary TEXT, kind TEXT NOT NULL DEFAULT 'edit',
      message_ts TEXT, created_at INTEGER NOT NULL, error TEXT
    );
    CREATE TABLE IF NOT EXISTS audit (at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, job_id TEXT, detail TEXT);
    CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, state TEXT NOT NULL, at INTEGER NOT NULL, tasks INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS agent_sessions (thread_ts TEXT PRIMARY KEY, session_id TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_keys (k TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, at INTEGER NOT NULL);
  `);
  try { db.exec("ALTER TABLE audit ADD COLUMN hash TEXT"); } catch { /* already there */ }
  for (const col of ['ops TEXT', 'files TEXT', "skill TEXT NOT NULL DEFAULT 'website'"]) { try { db.exec(`ALTER TABLE jobs ADD COLUMN ${col}`); } catch { /* already there */ } }
  const now = () => Date.now();
  return {
    /** true if this id is new (process it); false if Slack already delivered it. */
    firstSeen(id: string): boolean {
      db.prepare("DELETE FROM seen_events WHERE at < ?").run(now() - 24 * 3600_000);
      return db.prepare("INSERT OR IGNORE INTO seen_events VALUES (?, ?)").run(id, now()).changes === 1;
    },
    getAgentSession(threadTs: string): string | null {
      return (db.prepare("SELECT session_id FROM agent_sessions WHERE thread_ts = ?").get(threadTs) as { session_id: string } | undefined)?.session_id ?? null;
    },
    setAgentSession(threadTs: string, sessionId: string) {
      db.prepare("INSERT OR REPLACE INTO agent_sessions VALUES (?, ?, ?)").run(threadTs, sessionId, now());
    },
    createJob(j: Pick<Job, "id" | "channel" | "thread_ts" | "requester" | "text" | "kind"> & { skill?: string }) {
      db.prepare("INSERT INTO jobs (id,state,channel,thread_ts,requester,text,kind,created_at,skill) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(j.id, "queued", j.channel, j.thread_ts, j.requester, j.text, j.kind, now(), j.skill ?? "website");
    },
    /** The newest job that was started in this Slack thread (used to continue a conversation the bot paused with a question). */
    lastJobInThread: (threadTs: string) => db.prepare("SELECT * FROM jobs WHERE thread_ts = ? ORDER BY created_at DESC LIMIT 1").get(threadTs) as Job | undefined,
    getJob: (id: string) => db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Job | undefined,
    update(id: string, patch: Partial<Omit<Job, "id">>) {
      const keys = Object.keys(patch);
      if (!keys.length) return;
      // Column names cannot be bound as parameters, so they must come from a fixed list (values are always bound).
      const bad = keys.find((k) => !UPDATABLE.has(k));
      if (bad) throw new Error(`Not an updatable column: ${bad}`);
      db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k} = @${k}`).join(", ")} WHERE id = @id`).run({ ...patch, id });
    },
    /** Atomically claims a state transition so a double click cannot approve twice. */
    transition(id: string, from: JobState, to: JobState): boolean {
      return db.prepare("UPDATE jobs SET state = ? WHERE id = ? AND state = ?").run(to, id, from).changes === 1;
    },
    nextQueued: () => db.prepare("SELECT * FROM jobs WHERE state = 'queued' ORDER BY created_at LIMIT 1").get() as Job | undefined,
    stuck: (state: JobState) => db.prepare("SELECT * FROM jobs WHERE state = ?").all(state) as Job[],
    waitingConfirm: () => db.prepare("SELECT * FROM jobs WHERE state = 'awaiting_confirm'").all() as Job[],
    awaiting: () => db.prepare("SELECT * FROM jobs WHERE state = 'awaiting_approval'").all() as Job[],
    /** true the first time this meeting is seen: webhooks are delivered more than once. */
    meetingStart(id: string): boolean {
      if (db.prepare("INSERT OR IGNORE INTO meetings (id,state,at) VALUES (?,?,?)").run(id, "processing", now()).changes === 1) return true;
      return db.prepare("UPDATE meetings SET state = 'processing' WHERE id = ? AND state = 'failed'").run(id).changes === 1; // a failed run may be retried
    },
    meetingFinish(id: string, state: "posted" | "failed" | "empty", tasks = 0) { db.prepare("UPDATE meetings SET state = ?, tasks = ? WHERE id = ?").run(state, tasks, id); },
    meetingForget(id: string) { db.prepare("DELETE FROM meetings WHERE id = ? AND state = 'failed'").run(id); },
    /** true if this task has not been posted before (same meeting and same wording). */
    taskIsNew(key: string, meetingId: string): boolean { return db.prepare("INSERT OR IGNORE INTO task_keys (k,meeting_id,at) VALUES (?,?,?)").run(key, meetingId, now()).changes === 1; },
    /** Append-only log. Each row stores a hash of the previous row, so a deleted or edited row is detectable. */
    audit(actor: string, action: string, jobId?: string, detail?: string) {
      const prev = (db.prepare("SELECT hash FROM audit WHERE hash IS NOT NULL ORDER BY rowid DESC LIMIT 1").get() as { hash: string } | undefined)?.hash ?? "genesis";
      const at = now();
      const hash = auditHash(prev, at, actor, action, jobId ?? null, detail ?? null);
      db.prepare("INSERT INTO audit (at,actor,action,job_id,detail,hash) VALUES (?,?,?,?,?,?)").run(at, actor, action, jobId ?? null, detail ?? null, hash);
    },
    /** Walks the whole chain. Returns the first row that does not match, or null when the log is intact. */
    verifyAudit(): { ok: boolean; rows: number; brokenAtRow?: number } {
      const rows = db.prepare("SELECT rowid AS id, at, actor, action, job_id, detail, hash FROM audit WHERE hash IS NOT NULL ORDER BY rowid").all() as any[];
      let prev = "genesis";
      for (const r of rows) {
        if (auditHash(prev, r.at, r.actor, r.action, r.job_id, r.detail) !== r.hash) return { ok: false, rows: rows.length, brokenAtRow: r.id };
        prev = r.hash;
      }
      return { ok: true, rows: rows.length }; // catches edited rows and rows removed from the middle; the newest rows can only be checked against a saved copy
    },
    get paused() { return (db.prepare("SELECT v FROM settings WHERE k='paused'").get() as any)?.v === "1"; },
    setPaused(p: boolean) { db.prepare("INSERT INTO settings VALUES ('paused', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(p ? "1" : "0"); },
    close: () => db.close(),
  };
}
export type Db = ReturnType<typeof openDb>;
