import { platformOf, type Meeting, type Utterance } from "./extract";

const secs = (hms: unknown): number | undefined => {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(hms ?? ""));
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : undefined;
};

/**
 * Fathom (free plan includes API and webhooks) sends the whole meeting in one signed webhook, with the transcript
 * inside when "include transcript" is on. Fields follow Fathom's published OpenAPI schema: title, recording_id,
 * recording_start_time, calendar_invitees[], transcript[{speaker:{display_name}, text, timestamp "HH:MM:SS"}].
 * Fathom's own summary and action items are NOT used: we extract from the transcript ourselves, in the language spoken.
 */
export function parseFathomMeeting(p: any): { meeting: Meeting; utterances: Utterance[] } | null {
  if (!p || p.recording_id === undefined || !Array.isArray(p.transcript)) return null;
  const utterances: Utterance[] = [];
  for (const t of p.transcript) {
    const text = String(t?.text ?? "").trim();
    if (!text) continue;
    utterances.push({ speaker: String(t?.speaker?.display_name ?? "Unknown").trim() || "Unknown", text, at: secs(t?.timestamp) });
  }
  const names = new Set<string>();
  for (const i of p.calendar_invitees ?? []) if (i?.name) names.add(String(i.name).trim());
  for (const u of utterances) if (u.speaker !== "Unknown") names.add(u.speaker);
  const title = String(p.meeting_title ?? p.title ?? "Meeting").trim() || "Meeting";
  const date = String(p.recording_start_time ?? p.scheduled_start_time ?? p.created_at ?? new Date().toISOString()).slice(0, 10);
  return { meeting: { id: "fathom-" + String(p.recording_id), title, date, attendees: [...names], platform: platformOf(p.meeting_url) }, utterances };
}
