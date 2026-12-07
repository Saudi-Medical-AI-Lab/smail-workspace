// Manual check of the poster skill with the real model and a real browser. Usage: npx tsx scripts/eval-poster.mts [outdir]
import { writeFileSync } from "node:fs";
import { poster } from "../src/skills/poster";
import { runClaude } from "../src/parser";
import { envelope } from "../src/skills/types";

const out = process.argv[2] ?? ".";
const asks = [
  "poster for the SMAIL workshop at LEAP, March 3 2027, Riyadh, dark and bold",
  "clean light poster announcing SMAIL applications are open, no date",
  "make a poster for our upcoming event"   // a fact is missing: the right answer is a question, not a poster
];
for (const [i, ask] of asks.entries()) {
  const t0 = Date.now();
  const raw: any = await runClaude("claude", poster.prompt(ask), 240_000, { system: poster.system, schema: envelope(poster.dataSchema) });
  if (!raw.data) { console.log(i, "no data:", raw.question ?? raw.reply ?? "?"); continue; }
  const p = await poster.prepare(raw.data, {} as any);
  writeFileSync(`${out}/poster-${i}.png`, p.image!.data);
  console.log(i, `${Math.round((Date.now() - t0) / 1000)}s`, raw.data.format, "|", raw.understood);
}
