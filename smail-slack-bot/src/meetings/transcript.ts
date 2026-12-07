import type { Utterance } from "./extract";

/**
 * Turns a Recall.ai transcript download into utterances. Recall returns a list of speaker turns, each with the
 * participant and their words. This reader is tolerant on purpose (a few field spellings) and ignores what it does
 * not know. VERIFY against a real transcript before trusting it in production.
 */
export function parseRecallTranscript(json: unknown): Utterance[] {
  if (!Array.isArray(json)) return [];
  const out: Utterance[] = [];
  for (const turn of json as any[]) {
    const speaker = String(turn?.participant?.name ?? turn?.speaker ?? "Unknown").trim() || "Unknown";
    let text = "";
    let at: number | undefined;
    if (Array.isArray(turn?.words)) {
      text = turn.words.map((w: any) => String(w?.text ?? "")).join(" ").replace(/\s+([.,!?؟،])/g, "$1").trim();
      const first = turn.words[0];
      const t = first?.start_timestamp?.relative ?? first?.start_time ?? first?.start;
      if (typeof t === "number") at = t;
    } else if (typeof turn?.text === "string") {
      text = turn.text.trim();
      if (typeof turn?.start === "number") at = turn.start;
    }
    if (text) out.push({ speaker, text, at });
  }
  return out;
}

export const attendeesOf = (u: Utterance[]): string[] => [...new Set(u.map((x) => x.speaker).filter((s) => s !== "Unknown"))];
