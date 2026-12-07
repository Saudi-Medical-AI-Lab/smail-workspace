import { platformOf, type Meeting, type Utterance } from "./extract";
import { attendeesOf, parseRecallTranscript } from "./transcript";

export interface RecallConfig { recallApiKey: string; recallApiBase: string }

const pick = (o: any, ...paths: string[]) => { for (const p of paths) { const v = p.split(".").reduce((a, k) => a?.[k], o); if (v) return String(v); } return ""; };

/**
 * The webhook only says "a transcript is ready". This fetches it. Field names follow Recall.ai's documented
 * transcript.done flow (event -> transcript id -> download_url) but have NOT been checked against a live
 * account yet: verify with the first real meeting. Nothing here is sent anywhere except to Recall's own API.
 */
export async function fetchMeeting(c: RecallConfig, event: any, doFetch: typeof fetch = fetch): Promise<{ meeting: Meeting; utterances: Utterance[] } | null> {
  if (!c.recallApiKey) return null;
  const transcriptId = pick(event, "data.transcript.id", "data.data.transcript.id", "data.id");
  const botId = pick(event, "data.bot.id", "data.bot_id", "bot.id");
  if (!transcriptId) return null;
  // Recall's docs show both "Authorization: Token <key>" and a bare key. Try the first, fall back to the second.
  const api = async (url: string) => {
    let r = await doFetch(url, { headers: { authorization: `Token ${c.recallApiKey}` } });
    if (r.status === 401 || r.status === 403) r = await doFetch(url, { headers: { authorization: c.recallApiKey } });
    if (!r.ok) throw new Error(`Recall answered ${r.status}.`);
    return r;
  };
  const meta = await (await api(`${c.recallApiBase}/api/v1/transcript/${encodeURIComponent(transcriptId)}/`)).json() as any;
  const url: string = pick(meta, "data.download_url");
  const local = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(c.recallApiBase); // plain http only for a local test server
  if (!(url.startsWith("https://") || (local && url.startsWith(c.recallApiBase)))) throw new Error("Recall returned no usable transcript download address.");
  const utterances = parseRecallTranscript(await (await doFetch(url)).json());
  let title = "Meeting", date = new Date().toISOString().slice(0, 10), platform: string | undefined;
  if (botId) {
    try {
      const bot = await (await api(`${c.recallApiBase}/api/v1/bot/${encodeURIComponent(botId)}/`)).json() as any;
      title = pick(bot, "meeting_metadata.title", "meeting_url.meeting_id") || title;
      date = (pick(bot, "join_at", "recordings.0.started_at") || date).slice(0, 10);
      platform = platformOf(pick(bot, "meeting_url.platform", "meeting_url") ) ?? ({ zoom: "Zoom", google_meet: "Google Meet", microsoft_teams: "Microsoft Teams" } as Record<string, string>)[pick(bot, "meeting_url.platform")];
    } catch { /* the title is nice to have, not required */ }
  }
  return { meeting: { id: transcriptId, title, date, attendees: attendeesOf(utterances), platform }, utterances };
}
