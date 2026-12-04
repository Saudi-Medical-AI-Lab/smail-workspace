import { z } from "zod";
import type { Config } from "../config";
import type { Db, Job } from "../db";
import * as M from "../messages";
import { runClaude } from "../parser";
import { failJob, type Notifier } from "../worker";
import { SKILLS } from "./index";
import { envelope, type Skill } from "./types";

const Env = z.object({
  data: z.unknown().optional(), understood: z.string().max(300).optional(), question: z.string().max(400).optional(),
  reply: z.string().max(700).optional(), ignore: z.boolean().optional(),
}).passthrough();

/** One request for any non-website skill: parse (Claude, no tools) -> validate and prepare -> preview -> wait for Approve. */
export async function runSkillJob(c: Config, db: Db, n: Notifier, job: Job, quiet = false): Promise<void> {
  const skill = SKILLS[job.skill];
  try {
    if (!skill) throw new Error(`Unknown skill ${job.skill}`);
    db.update(job.id, { state: "parsing" });
    if (!quiet) await n.status(job, M.progress(1, undefined, skill.steps));
    const parsed = Env.safeParse(await runClaude(c.claudeBin, skill.prompt(job.text), c.claudeTimeoutMs, { system: skill.system, schema: envelope(skill.dataSchema) }));
    if (!parsed.success) throw new Error("The model's answer did not match the expected format.");
    const env = parsed.data;
    if (!env.data) {
      if (env.ignore && !env.reply) { db.update(job.id, { state: "declined", error: "ignored (not a request)" }); if (!quiet) await n.remove?.(job); return; }
      db.update(job.id, { state: "declined", error: env.question ?? "chat reply" });
      await n.status(job, env.question ? M.needInfo(env.question) : M.chat(env.reply ?? `I can help with ${skill.label.toLowerCase()}s. What would you like?`));
      return;
    }
    await n.status(job, M.progress(2, env.understood, skill.steps));
    const prep = await skill.prepare(env.data, { c, job });
    if (prep.image) await n.upload?.(job, prep.image.data, prep.image.name, prep.image.title);
    db.update(job.id, { state: "awaiting_approval", ops: JSON.stringify(prep.payload), summary: JSON.stringify(prep.items) });
    db.audit(job.requester, "prepared:" + skill.name, job.id, prep.items.map((i) => i.text).join("; ").slice(0, 200));
    await n.status(job, M.skillReview(job, skill.label, prep.items, skill.approveText));
  } catch (e) {
    await failJob(c, db, n, job, e);
  }
}

/** After Approve: do the one real action. Test mode (DRY_RUN) never does it. */
export async function approveSkill(c: Config, db: Db, n: Notifier, job: Job, actor: string): Promise<void> {
  const skill = SKILLS[job.skill];
  try {
    if (!skill) throw new Error(`Unknown skill ${job.skill}`);
    if (c.dryRun) { db.update(job.id, { state: "declined" }); await n.status(job, M.skillDone(actor, "Test mode: nothing was posted.")); return; }
    const msg = await skill.commit(JSON.parse(job.ops ?? "null"), { c, job, io: { upload: async (j, d, name, title) => { await n.upload?.(j, d, name, title); } } });
    db.update(job.id, { state: "live" });
    await n.status(job, M.skillDone(actor, msg));
  } catch (e) {
    db.update(job.id, { state: "awaiting_approval" }); // buttons come back so they can retry
    await n.status(job, M.skillReview(job, skill?.label ?? "Request", JSON.parse(job.summary ?? "[]"), skill?.approveText ?? "Approve")).catch(() => {});
    await n.note(job, M.failed("I couldn't finish that. Nothing was sent. The buttons are back, so you can try again.")).catch(() => {});
  }
}
export type { Skill };
