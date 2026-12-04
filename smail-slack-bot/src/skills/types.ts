import type { Config } from "../config";
import type { Job } from "../db";
import type { Item } from "../messages";

/** What a skill shows the person before anything happens. No outside side effects while preparing. */
export interface Prepared {
  items: Item[];             // plain-language lines for the review card
  payload: unknown;          // stored with the job, handed back to commit() after Approve
  image?: { name: string; data: Buffer; title: string };  // optional preview file, uploaded in the thread
}

/** The only ways a skill may talk to the outside, passed in so tests can fake them. */
export interface SkillIO {
  upload(job: Job, data: Buffer, name: string, title: string): Promise<void>;
}

/**
 * A skill is a fixed pipeline: Claude returns JSON (no tools), code validates and prepares a preview,
 * a person approves, then commit() does the one real action. Skills never get secrets or a send function.
 */
export interface Skill {
  name: string;
  label: string;
  steps: string[];                       // progress checklist labels
  approveText: string;                   // text on the approve button
  matches(text: string): boolean;        // cheap routing, no model call
  system: string;                        // system prompt for the model
  dataSchema: object;                    // JSON schema of the `data` the model returns
  prompt(text: string): string;          // user prompt (untrusted text is quoted)
  prepare(data: unknown, ctx: { c: Config; job: Job }): Promise<Prepared>;
  commit(payload: unknown, ctx: { c: Config; job: Job; io: SkillIO }): Promise<string>;
}

/** Every skill answers inside the same envelope, so questions, chat and "not for me" work the same everywhere. */
export const envelope = (dataSchema: object) => ({
  type: "object",
  properties: {
    data: dataSchema,
    understood: { type: "string" },
    question: { type: "string" },
    reply: { type: "string" },
    ignore: { type: "boolean" },
  },
} as const);

export interface Envelope { data?: unknown; understood?: string; question?: string; reply?: string; ignore?: boolean }
