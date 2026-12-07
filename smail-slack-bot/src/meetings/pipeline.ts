import { createHash } from "node:crypto";
import type { Db } from "../db";
import * as M from "../messages";
import type { Msg } from "../messages";
import { extractTasks, type Meeting, type Utterance } from "./extract";

export interface MeetingDeps {
  db: Db;
  claudeBin: string;
  post(m: Msg): Promise<void>;                                // posts into the tasks channel (Slack is the only outlet)
  extract?: typeof extractTasks;                             // swapped for a fake in tests
}

const key = (meetingId: string, title: string) => createHash("sha1").update(meetingId + "|" + title.toLowerCase().replace(/\s+/g, " ").trim()).digest("hex");

/**
 * A finished meeting becomes one Slack post. Safe to call twice for the same meeting (webhooks repeat):
 * the second call does nothing, and a failed run can be retried.
 */
export async function processMeeting(d: MeetingDeps, m: Meeting, utterances: Utterance[]): Promise<"posted" | "empty" | "duplicate" | "failed"> {
  if (!d.db.meetingStart(m.id)) return "duplicate";
  try {
    if (utterances.length < 3) { d.db.meetingFinish(m.id, "empty"); return "empty"; }
    const { tasks, others } = await (d.extract ?? extractTasks)(d.claudeBin, utterances, m);
    const fresh = tasks.filter((t) => d.db.taskIsNew(key(m.id, t.title), m.id));
    if (!fresh.length) { d.db.meetingFinish(m.id, "empty"); if (!tasks.length) await d.post(M.meetingNoTasks(m.title)); return "empty"; }
    await d.post(M.meetingTasks(m.title, m.date, fresh, others, m.platform));
    d.db.meetingFinish(m.id, "posted", fresh.length);
    d.db.audit("recall", "meeting_tasks", m.id, `${fresh.length} tasks`);
    return "posted";
  } catch (e) {
    d.db.meetingFinish(m.id, "failed");
    await d.post(M.meetingFailed(m.title)).catch(() => {});
    console.error(JSON.stringify({ meeting: m.id, err: e instanceof Error ? e.message : String(e) }));
    return "failed";
  }
}
