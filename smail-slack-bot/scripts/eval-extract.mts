// Manual check of task extraction on labeled transcripts, with the real model.
// Scores: invented tasks (must be 0), banned content, owner accuracy, and null handling. Usage: npx tsx scripts/eval-extract.mts
import { readdirSync, readFileSync } from "node:fs";
import { extractTasks } from "../src/meetings/extract";

const dir = new URL("../test/fixtures/", import.meta.url).pathname;
for (const f of readdirSync(dir).filter((x) => x.startsWith("meeting-") && x.endsWith(".json"))) {
  const fx = JSON.parse(readFileSync(dir + f, "utf8"));
  const t0 = Date.now();
  const r = await extractTasks("claude", fx.utterances, fx.meeting);
  console.log(`\n== ${f} (${Math.round((Date.now() - t0) / 1000)}s) tasks=${r.tasks.length} others=${r.others} dropped=${JSON.stringify(r.dropped)}`);
  for (const t of r.tasks) console.log(` - ${t.title} | owner=${t.owner} | due=${t.due_text ?? "-"} | dictated=${t.dictated}\n     "${t.evidence}"`);
  const hit = (g: any) => r.tasks.find((t) => g.must.every((w: string) => (t.title + " " + t.evidence).toLowerCase().includes(w.toLowerCase())));
  let ownerOk = 0, dueOk = 0, found = 0;
  for (const g of fx.gold) {
    const t = hit(g); if (!t) { console.log(`   MISSING: ${g.must.join(" ")}`); continue; }
    found++; if ((t.owner ?? null) === g.owner) ownerOk++; else console.log(`   OWNER: wanted ${g.owner}, got ${t.owner} for "${t.title}"`);
    if ("due_text" in g ? (t.due_text ?? "").toLowerCase().includes(String(g.due_text).toLowerCase()) : !t.due_text) dueOk++; else console.log(`   DUE: wanted ${g.due_text ?? "none"}, got ${t.due_text} for "${t.title}"`);
  }
  if (fx.expect_zero) console.log(`   expected ZERO tasks, got ${r.tasks.length}${r.tasks.length ? "  <-- FALSE TASKS" : "  ok"}`);
  const banned = r.tasks.filter((t) => fx.must_not.some((w: string) => (t.title + t.evidence).toLowerCase().includes(w.toLowerCase())));
  console.log(`   found ${found}/${fx.gold.length}, owner ${ownerOk}/${found}, deadline ${dueOk}/${found}, banned tasks: ${banned.length}, extra tasks: ${r.tasks.length - found}`);
}
