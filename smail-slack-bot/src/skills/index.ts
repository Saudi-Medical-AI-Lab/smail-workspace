import type { Skill } from "./types";
import { poster } from "./poster";

/** All skills. The website skill is the original flow in worker.ts and is not listed here. */
export const SKILLS: Record<string, Skill> = { poster };

/** Which skills are switched on, from SKILLS_ENABLED (comma separated). Off by default. */
export const enabledSkills = (env = process.env.SKILLS_ENABLED ?? ""): string[] =>
  env.split(",").map((s) => s.trim()).filter((s) => s in SKILLS);

/** Cheap routing: an explicit "poster:" prefix, or clear words. Anything else is the website skill. */
export function routeSkill(text: string, enabled = enabledSkills()): string {
  const t = text.trim().toLowerCase();
  for (const name of enabled) {
    if (t.startsWith(name + ":") || SKILLS[name].matches(t)) return name;
  }
  return "website";
}

/** Slack users allowed to use a non-website skill: SKILL_USERS_<NAME>, else AGENT_USER_IDS. Never "*" unless named. */
export function skillUsers(name: string, env = process.env): string[] {
  const raw = env["SKILL_USERS_" + name.toUpperCase()] ?? env.AGENT_USER_IDS ?? "";
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}
