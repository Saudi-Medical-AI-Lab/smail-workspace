import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { writeFileSync, chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRepo, seed, mentor } from "../../smail-mcp/test/fakeRepo";
import { applyOps, loadSummary } from "../src/apply";
import { assertAllowedPaths } from "../src/branch";
import { openDb } from "../src/db";
import { normalizeImage, downloadSlackFile } from "../src/images";
import { Op, ParseResult } from "../src/ops";
import { buildPrompt, runClaude, ClaudeAuthError, ClaudeLimitError } from "../src/parser";

describe("ops schema", () => {
  it("accepts a person op and rejects unknown ops", () => {
    expect(ParseResult.safeParse({ ops: [{ op: "upsert_person", person: mentor() }] }).success).toBe(true);
    expect(ParseResult.safeParse({ ops: [{ op: "delete_everything" }] }).success).toBe(false);
    expect(Op.safeParse({ op: "remove_item", kind: "repo", id: "x" }).success).toBe(false);
  });
});

describe("applyOps", () => {
  it("adds a mentor with a photo and writes it under images/mentors", async () => {
    const repo = new FakeRepo(seed());
    const photo = await sharp({ create: { width: 1200, height: 900, channels: 3, background: "#888" } }).png().toBuffer();
    const img = await normalizeImage(photo);
    const lines = await applyOps(repo, [{ op: "upsert_person", person: mentor(), attachment: 0 }], [{ ...img, name: "a" }]);
    expect(lines[0].text).toBe("Add mentor: Dr. Jane Doe");
    expect(lines[0].detail).toContain("Assistant Professor · أستاذ مساعد");
    expect(lines[0].image).toBeUndefined(); // only shown when a preview base is given
    const added = repo.json("data/people.json").find((p: any) => p.name === "Dr. Jane Doe");
    expect(added.image).toBe("images/mentors/dr-jane-doe.jpg");
    expect(added.placeholder).toBeUndefined();
    expect(repo.files.get("images/mentors/dr-jane-doe.jpg")).toMatch(/^base64:/);
  });
  it("rejects a person missing Arabic text and writes nothing", async () => {
    const repo = new FakeRepo(seed());
    await expect(applyOps(repo, [{ op: "upsert_person", person: mentor({ title: { en: "Prof" } }) }], [])).rejects.toThrow(/Arabic/);
    expect(repo.commits).toBe(0);
  });
  it("posts news that has no link (the site needs the field, an empty one is allowed)", async () => {
    const repo = new FakeRepo(seed());
    const news = { title: { en: "Workshop Sunday", ar: "ورشة الأحد" }, summary: { en: "Free entry", ar: "دخول مجاني" }, date: "2026-12", tag: "event" };
    const lines = await applyOps(repo, [{ op: "post_news", news } as any], []);
    expect(JSON.stringify(lines)).toContain("Workshop Sunday");
    expect(repo.json("data/news.json").some((n: any) => n.title.en === "Workshop Sunday" && n.link === "")).toBe(true);
  });
  it("renames an older person who has no Arabic title, keeping their existing text; a changed title still needs Arabic", async () => {
    const repo = new FakeRepo(seed());
    await applyOps(repo, [{ op: "update_person", id: "ann-lee-c1", patch: { name: "Ann Leigh" } }], []);
    const p = repo.json("data/people.json").find((x: any) => x.name === "Ann Leigh");
    expect(p.id).toBe("ann-leigh-c1");
    expect(p.title).toEqual({ en: "Professor" });
    expect(p.affiliation).toEqual({ en: "KAU" });
    await expect(applyOps(repo, [{ op: "update_person", id: "ann-leigh-c1", patch: { title: { en: "Dean" } } }], [])).rejects.toThrow(/Arabic/);
  });
  it("renames an older person whose saved link is not https, and keeps that link; a new bad link is still refused", async () => {
    const repo = new FakeRepo(seed());
    const people = repo.json("data/people.json"); people[0].link = "linkedin.com/in/ann"; repo.files.set("data/people.json", JSON.stringify(people));
    await applyOps(repo, [{ op: "update_person", id: "ann-lee-c1", patch: { name: "Ann Leigh" } }], []);
    expect(repo.json("data/people.json").find((x: any) => x.name === "Ann Leigh").link).toBe("linkedin.com/in/ann");
    await expect(applyOps(repo, [{ op: "update_person", id: "ann-leigh-c1", patch: { link: "http://x.org" } }], [])).rejects.toThrow(/https/);
  });
  it("rejects a bad attachment index", async () => {
    await expect(applyOps(new FakeRepo(seed()), [{ op: "upsert_person", person: mentor(), attachment: 2 }], [])).rejects.toThrow(/attachment 3/);
  });
  it("refuses secrets in content", async () => {
    await expect(applyOps(new FakeRepo(seed()), [{ op: "upsert_person", person: mentor({ name: "ghp_" + "a".repeat(30) }) }], [])).rejects.toThrow(/secret/i);
  });
  it("hides and removes", async () => {
    const repo = new FakeRepo(seed());
    await applyOps(repo, [{ op: "set_visibility", kind: "person", id: "ann-lee-c1", published: false }], []);
    expect(repo.json("data/people.json")[0].published).toBe(false);
    await applyOps(repo, [{ op: "remove_item", kind: "person", id: "ann-lee-c1" }], []);
    expect(repo.json("data/people.json")).toHaveLength(0);
  });
  it("summarises ids for the parser", async () => {
    const s = await loadSummary(new FakeRepo(seed()));
    expect(s.people[0]).toMatchObject({ id: "ann-lee-c1", group: "mentor" });
    expect(s.cohorts).toEqual([1, 3]);
  });
});

describe("path allow-list", () => {
  it("allows data and image paths, blocks everything else", () => {
    expect(() => assertAllowedPaths(["data/people.json", "images/staff/a.jpg"])).not.toThrow();
    for (const bad of ["index.html", "JS/content.js", ".github/workflows/x.yml", "CNAME", "images/other/a.jpg", "data/../index.html"]) {
      expect(() => assertAllowedPaths([bad])).toThrow(/not allowed to edit/);
    }
  });
});

describe("images", () => {
  it("shrinks big images and rejects non-images", async () => {
    const big = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#123" } }).jpeg().toBuffer();
    const out = await normalizeImage(big);
    const meta = await sharp(out.data).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(800);
    await expect(normalizeImage(Buffer.from("<html>not an image</html>"))).rejects.toThrow(/PNG, JPEG or WebP/);
  });
  it("never sends the Slack token to other hosts", async () => {
    await expect(downloadSlackFile("https://evil.example.com/x.png", "xoxb-secret")).rejects.toThrow(/non-Slack/);
    await expect(downloadSlackFile("http://files.slack.com/x.png", "xoxb-secret")).rejects.toThrow(/non-Slack/);
  });
});

describe("db", () => {
  it("dedupes events and guards double approval", () => {
    const db = openDb(":memory:");
    expect(db.firstSeen("Ev1")).toBe(true);
    expect(db.firstSeen("Ev1")).toBe(false);
    db.createJob({ id: "j1", channel: "C", thread_ts: "1", requester: "U", text: "t", kind: "edit" });
    db.update("j1", { state: "awaiting_approval" });
    expect(db.transition("j1", "awaiting_approval", "merging")).toBe(true);
    expect(db.transition("j1", "awaiting_approval", "merging")).toBe(false);
    db.setPaused(true);
    expect(db.paused).toBe(true);
  });
});

describe("claude runner", () => {
  const fake = (script: string) => {
    const f = join(mkdtempSync(join(tmpdir(), "fakeclaude-")), "claude");
    writeFileSync(f, "#!/bin/sh\ncat >/dev/null\n" + script);
    chmodSync(f, 0o755);
    return f;
  };
  it("reads structured output", async () => {
    const bin = fake(`echo '{"is_error":false,"structured_output":{"ops":[]}}'`);
    expect(await runClaude(bin, "x", 5000)).toEqual({ ops: [] });
  });
  it("maps expired login and limits to typed errors", async () => {
    await expect(runClaude(fake(`echo '401 Invalid bearer token' >&2; exit 1`), "x", 5000)).rejects.toBeInstanceOf(ClaudeAuthError);
    await expect(runClaude(fake(`echo 'usage limit reached' >&2; exit 1`), "x", 5000)).rejects.toBeInstanceOf(ClaudeLimitError);
  });
  it("times out", async () => {
    await expect(runClaude(fake("sleep 5"), "x", 300)).rejects.toThrow(/timed out/);
  });
  it("neutralises triple quotes in untrusted text", () => {
    expect(buildPrompt('a """ b', 0, { people: [], news: [], cohorts: [] })).not.toMatch(/a """ b/);
  });
});

import { syncStaffJsonLd, syncLlmsStats } from "../src/sitefiles";
import { rebase } from "../src/preview";
import { syncSiteFiles } from "../src/sitefiles";

const page = (people: any[]) => `<head>\n    <script type="application/ld+json">\n    ${JSON.stringify({ "@context": "https://schema.org", "@graph": people }, null, 2).split("\n").join("\n    ")}\n    </script>\n</head>`;
const org = { "@type": "Organization", "@id": "https://smail.org.sa/#organization", name: "SMAIL" };
const person = (id: string, name: string, extra: any = {}) => ({ "@type": "Person", "@id": "https://smail.org.sa/staff.html#" + id, name, ...extra });
const ids = (html: string) => JSON.parse(html.match(/ld\+json">([\s\S]*?)<\/script>/)![1])["@graph"].map((g: any) => g["@id"].split("#")[1] ?? "org");

describe("staff JSON-LD sync", () => {
  it("is a no-op (byte-identical) when already in sync", () => {
    const html = page([org, person("ann", "Ann")]);
    expect(syncStaffJsonLd(html, [{ id: "ann", name: "Ann", group: "staff" }])).toBe(html);
  });
  it("adds new staff with title and link, keeps hand-written entries untouched", () => {
    const html = page([org, person("ann", "Ann", { sameAs: ["https://a", "https://b"], jobTitle: "Founder" })]);
    const out = syncStaffJsonLd(html, [
      { id: "ann", name: "Ann", group: "staff" },
      { id: "sara", name: "Sara Ali", group: "staff", title: { en: "Lead" }, link: "https://www.linkedin.com/in/sara" },
    ]);
    const g = JSON.parse(out.match(/ld\+json">([\s\S]*?)<\/script>/)![1])["@graph"];
    expect(g.find((x: any) => x.name === "Ann").sameAs).toHaveLength(2);
    expect(g.find((x: any) => x.name === "Sara Ali")).toMatchObject({ jobTitle: "Lead", sameAs: ["https://www.linkedin.com/in/sara"] });
  });
  it("removes hidden/removed staff but never the Organization; follows renames", () => {
    const html = page([org, person("ann", "Ann"), person("bob", "Bob")]);
    const out = syncStaffJsonLd(html, [{ id: "ann", name: "Ann B", group: "staff_alumni" }, { id: "bob", name: "Bob", group: "staff", published: false }]);
    expect(ids(out)).toEqual(["organization", "ann"]);
    expect(out).toContain("Ann B");
  });
  it("ignores mentors and students", () => {
    const html = page([org]);
    expect(syncStaffJsonLd(html, [{ id: "m", name: "M", group: "mentor" }])).toBe(html);
  });
});

describe("llms stats and site-file commit", () => {
  const people = [...Array(21)].map((_, i) => ({ id: "m" + i, name: "M" + i, group: "mentor" })).concat([...Array(5)].map((_, i) => ({ id: "s" + i, name: "S" + i, group: "student" })));
  it("updates the counts line", () => {
    expect(syncLlmsStats("x\nCurrent program stats: 20+ mentors, 31+ students, cohorts ongoing.\n", people)).toContain("21+ mentors, 5+ students");
  });
  it("commits only when something changed", async () => {
    const repo = new FakeRepo({
      "data/people.json": [{ id: "t", group: "staff", name: "Tess", published: true }],
      "staff.html": page([org]),
      "llms.txt": "Current program stats: 0+ mentors, 0+ students, cohorts ongoing.",
    });
    expect(await syncSiteFiles(repo)).toBe(true);
    expect(ids(repo.files.get("staff.html")!)).toEqual(["organization", "t"]);
    expect(await syncSiteFiles(repo)).toBe(false);
  });
});

describe("preview rebase", () => {
  it("keeps root-absolute links inside the preview and leaves external ones alone", () => {
    const html = rebase("a.html", `<a href="/">h</a><a href="/#about">a</a><img src="/images/x.png"><a href="https://x.org/">e</a><a href="//cdn/x">c</a><a href="staff.html">r</a>`, "abc");
    expect(html).toBe(`<a href="/abc/">h</a><a href="/abc/#about">a</a><img src="/abc/images/x.png"><a href="https://x.org/">e</a><a href="//cdn/x">c</a><a href="staff.html">r</a>`);
    expect(rebase("news.json", `[{"link": "/news.html"},{"link":"https://x"}]`, "abc")).toBe(`[{"link": "/abc/news.html"},{"link":"https://x"}]`);
    expect(rebase("navbarScript.js", `window.location.href = '/';`, "abc")).toContain("'/abc/'");
  });
});

import * as M from "../src/messages";

describe("slack messages", () => {
  const job = { id: "j1", requester: "U1" };
  const items = [{ text: "Add mentor: Sara <Ali> & co", detail: "Cohort 3\nAssociate Professor · أستاذ مشارك", image: "https://p.example.com/abc/images/mentors/sara.jpg" }, { text: "Hide student x" }];
  const walk = (m: M.Msg) => { expect(m.text.length).toBeGreaterThan(0); expect(m.text.length).toBeLessThanOrEqual(300 + 50); expect(m.blocks.length).toBeLessThanOrEqual(50); return JSON.stringify(m.blocks); };

  it("review card: header, photo, preview link button, approve+decline with ids, expiry, dry-run note", () => {
    const m = M.review(job, items, "https://p.example.com/abc/", { dryRun: true });
    const actions = m.blocks.find((b) => b.type === "actions");
    expect(actions.block_id).toBe("job:j1");
    expect(actions.elements.map((e: any) => e.action_id)).toEqual(["open_preview", "approve", "decline"]);
    expect(actions.elements[0].url).toBe("https://p.example.com/abc/");
    expect(actions.elements[1].value).toBe("j1");
    expect(actions.elements[1].confirm).toBeTruthy();
    const j = walk(m);
    expect(j).toContain("image_url");
    expect(j).toContain("Test mode");
    expect(j).toContain("Sara &lt;Ali&gt; &amp; co"); // Slack control characters are escaped
    expect(m.blocks[0].text.text).toBe("Please check these 2 changes");
  });
  it("every result state removes the buttons and names who acted", () => {
    for (const m of [M.publishing("U2", items), M.live("U2", items, "https://smail.org.sa"), M.publishedWaiting("U2", items, "https://smail.org.sa"), M.declined("U2", items), M.dryRunDone("U2", items), M.undone("U2", "x"), M.expired()]) {
      expect(walk(m)).not.toContain('"actions"');
    }
    expect(JSON.stringify(M.live("U2", items, "https://smail.org.sa"))).toContain("<@U2>");
  });
  it("caps long lists and long text", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ text: "Add person " + i }));
    const m = M.review(job, many, "https://p/x/");
    expect(m.blocks.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(m.blocks)).toContain("and 20 more");
    const long = M.review(job, [{ text: "t", detail: "d".repeat(5000) }], "https://p/x/");
    for (const b of long.blocks) if (b.text?.text) expect(b.text.text.length).toBeLessThanOrEqual(3000);
  });
  it("turns the model's markdown into Slack formatting", () => {
    expect(M.slackify("**Email 1:** hi\n# Next\n- a\n* b")).toBe("*Email 1:* hi\n*Next*\n• a\n• b");
  });
  it("shows markdown tables as aligned text Slack can display", () => {
    const out = M.slackify("Totals:\n| Cohort | Applicants |\n|---|---|\n| Cohort 1 | 71 |\n| *Total* | *432* |\nDone");
    expect(out).toContain("```\nCohort");
    expect(out).not.toContain("|---");
    expect(out).toMatch(/Cohort 1\s+71/);
    expect(out).toContain("Total");
    expect(out).toContain("Done");
  });
  it("puts a markdown table into a native Slack table block, with text around it and numbers right-aligned", () => {
    const t = M.withTable("Applicants per cohort:\n\n| Cohort | Applicants | Growth |\n|---|---|---|\n| Cohort 1 | 71 | n/a |\n| **Total** | 432 | |\n\n• Done");
    expect(t).not.toBeNull();
    expect(t!.blocks.map((b: any) => b.type)).toEqual(["section", "table", "section"]);
    const tb: any = t!.blocks[1];
    expect(tb.rows).toHaveLength(3);
    expect(tb.rows[2][0].text).toBe("Total");
    expect(tb.rows[2][2].text).toBe("—");
    expect(tb.column_settings).toEqual([{}, { align: "right" }, { align: "right" }]);
    expect(M.withTable("no table here")).toBeNull();
    expect(M.withTable("| a |\n|---|\n" + Array.from({ length: 120 }, () => "| x |").join("\n"))).toBeNull(); // too many rows for one table
  });
  it("help for an agent-first admin describes the agent, not the old step-by-step flow", () => {
    const h = JSON.stringify(M.help({ agent: true, agentFirst: true, meetings: true }));
    for (const w of ["full access", "Drive and Sheets", "Approve and publish", "classic:", "Meeting tasks"]) expect(h).toContain(w);
    expect(h).not.toContain("agent: check");
    walk(M.help({ agent: true, agentFirst: true }));
  });
  it("help and error messages render", () => {
    for (const m of [M.help(), M.failedGeneric(), M.authDown(), M.limitHit(), M.needInfo("Which cohort?"), M.noChange(), M.undoCard(job, "Add x"), M.working()]) walk(m);
    expect(JSON.stringify(M.help())).toContain("undo");
    const all = JSON.stringify(M.help({ skills: ["poster", "sendmail", "email", "drive"], meetings: true }));
    for (const w of ["poster", "Send this email", "inbox", "Meeting tasks", "Approve"]) expect(all).toContain(w);
    expect(JSON.stringify(M.help())).not.toMatch(/poster|Send this email|inbox/); // only what is switched on and allowed
    walk(M.help({ skills: ["poster", "sendmail", "email", "drive"], meetings: true }));
  });
});

describe("untrusted input (prompt injection, SQL injection, mentions)", () => {
  it("model replies lose links and mass mentions", () => {
    const out = M.chat("Hi <!channel> <@U123> see https://evil.example.com/x and www.evil.io or https://smail.org.sa/news.html");
    const t = JSON.stringify(out);
    expect(t).not.toContain("evil");
    expect(t).not.toContain("<!channel>");
    expect(t).not.toContain("<@U123>");
    expect(t).toContain("https://smail.org.sa/news.html");
    expect(M.cleanReply("x".repeat(5000)).length).toBeLessThanOrEqual(600);
  });
  it("SQL in a message is stored as plain text, and unknown columns cannot be updated", () => {
    const db = openDb(":memory:");
    const evil = "x'); DROP TABLE jobs;--";
    db.createJob({ id: "a", channel: "C", thread_ts: "1", requester: evil, text: evil, kind: "edit" });
    expect(db.getJob("a")!.text).toBe(evil);
    db.update("a", { error: evil });
    expect(db.getJob("a")!.error).toBe(evil);
    expect(() => db.update("a", { ["state = 'live', text"]: "x" } as any)).toThrow(/updatable/);
    expect(db.getJob("a")).toBeTruthy(); // table still there
  });
});

describe("saving usage", () => {
  it("skips trivial messages and limits bursts", async () => {
    const { isTrivial, makeLimiter } = await import("../src/parser");
    for (const t of ["lmao", "👍", ":thumbsup:", "ok!", "  ", "<@U1>"]) expect(isTrivial(t)).toBe(true);
    for (const t of ["hi", "add Sara Ali", "what can you do?", "مرحبا"]) expect(isTrivial(t)).toBe(false);
    const ok = makeLimiter(2, 60_000);
    expect([ok(), ok(), ok()]).toEqual([true, true, false]);
  });
});

describe("claude runner does not misread a good answer", () => {
  const fake = (script: string) => { const f = join(mkdtempSync(join(tmpdir(), "fakeclaude-")), "claude"); writeFileSync(f, "#!/bin/sh\ncat >/dev/null\n" + script); chmodSync(f, 0o755); return f; };
  it("a successful answer containing 429 / 401 / oauth is NOT an error", async () => {
    const bin = fake(`echo '{"is_error":false,"duration_ms":4290,"uuid":"x401y","structured_output":{"ops":[],"reply":"the oauth rate limit 429 is explained here"}}'`);
    expect(await runClaude(bin, "x", 5000)).toEqual({ ops: [], reply: "the oauth rate limit 429 is explained here" });
  });
  it("a real 429 reported in the JSON still maps to the limit error", async () => {
    const bin = fake(`echo '{"is_error":true,"api_error_status":429,"result":"Too many requests"}'`);
    await expect(runClaude(bin, "x", 5000)).rejects.toBeInstanceOf(ClaudeLimitError);
  });
});

describe("registration forms", () => {
  it("applyOps changes the form and describes it in plain words", async () => {
    const repo = new FakeRepo({ ...seed(), "data/site.json": JSON.stringify({ applications: { student: { open: false, link: "https://forms.gle/s" } } }) });
    const items = await applyOps(repo, [{ op: "set_application", application: { target: "student", open: true, period: { en: "Jan 1 to Feb 1", ar: "من 1 يناير إلى 1 فبراير" } } }], []);
    expect(items[0].text).toBe("Student form: open it, new dates");
    expect(repo.json("data/site.json").applications.student).toMatchObject({ open: true, link: "https://forms.gle/s" });
  });
  it("refuses to open a form that has no link", async () => {
    const repo = new FakeRepo({ ...seed(), "data/site.json": JSON.stringify({}) });
    await expect(applyOps(repo, [{ op: "set_application", application: { target: "mentor", open: true } }], [])).rejects.toThrow(/link/);
  });
});

describe("edits that only change part of something", () => {
  const withStudent = () => {
    const base = seed();
    return new FakeRepo({ ...base, "data/people.json": JSON.stringify([{ id: "ehab-alqumboz-c1", group: "student", cohort: 1, order: 0, published: true, name: "Ehab Alqumboz", image: "images/male-icon.png", affiliation: { en: "University of Jeddah", ar: "جامعة جدة" }, mentor: "Yahya Bokhari" }]), "data/cohorts.json": JSON.stringify([{ id: 1, label: { en: "Cohort 1", ar: "الدفعة الأولى" }, status: "completed", published: true }, { id: 3, label: { en: "Cohort 3", ar: "الدفعة الثالثة" }, status: "coming_soon", published: true }]), "data/site.json": JSON.stringify({ banner: { published: true, text: { en: "Hi", ar: "مرحبا" } } }) });
  };
  it("renames a student without asking for the university again", async () => {
    const repo = withStudent();
    await applyOps(repo, [{ op: "update_person", id: "ehab-alqumboz-c1", patch: { name: "Ehab Alqumbouz" } }], []);
    const p = repo.json("data/people.json")[0];
    expect(p).toMatchObject({ name: "Ehab Alqumbouz", id: "ehab-alqumbouz-c1", mentor: "Yahya Bokhari", affiliation: { en: "University of Jeddah" } });
  });
  it("moves someone to another cohort and keeps everything else", async () => {
    const repo = withStudent();
    await applyOps(repo, [{ op: "update_person", id: "ehab-alqumboz-c1", patch: { cohort: 3 } }], []);
    expect(repo.json("data/people.json")[0]).toMatchObject({ cohort: 3, id: "ehab-alqumboz-c3", affiliation: { en: "University of Jeddah" } });
  });
  it("hides the banner without repeating its text, and marks a cohort open without its label", async () => {
    const repo = withStudent();
    await applyOps(repo, [{ op: "set_banner", banner: { published: false } }, { op: "upsert_cohort", cohort: { id: 3, status: "open" } }], []);
    expect(repo.json("data/site.json").banner).toMatchObject({ published: false, text: { en: "Hi" } });
    expect(repo.json("data/cohorts.json").find((c: any) => c.id === 3)).toMatchObject({ status: "open", label: { en: "Cohort 3" } });
  });
});

import { createHmac } from "node:crypto";
import { verifyWebhook } from "../src/meetings/webhook";
import { parseRecallTranscript } from "../src/meetings/transcript";
import { chunkTranscript, preferDictated, validateTasks } from "../src/meetings/extract";
import { processMeeting } from "../src/meetings/pipeline";
import fixture from "./fixtures/meeting-smail-sync.json";

describe("recall webhook signature", () => {
  const secretRaw = Buffer.from("super-secret-key").toString("base64"); const secret = "whsec_" + secretRaw;
  const sign = (id: string, ts: string, body: string) => "v1," + createHmac("sha256", Buffer.from(secretRaw, "base64")).update(`${id}.${ts}.${body}`).digest("base64");
  const now = 1_800_000_000_000; const ts = String(now / 1000); const body = '{"event":"transcript.done"}';
  it("accepts a good signature, in either header style", () => {
    expect(verifyWebhook({ "webhook-id": "m1", "webhook-timestamp": ts, "webhook-signature": sign("m1", ts, body) }, body, secret, now)).toBe(true);
    expect(verifyWebhook({ "svix-id": "m1", "svix-timestamp": ts, "svix-signature": sign("m1", ts, body) }, body, secret, now)).toBe(true);
  });
  it("rejects a changed body, a wrong secret, a missing header, and an old or future timestamp", () => {
    const h = { "webhook-id": "m1", "webhook-timestamp": ts, "webhook-signature": sign("m1", ts, body) };
    expect(verifyWebhook(h, body + " ", secret, now)).toBe(false);
    expect(verifyWebhook(h, body, "whsec_" + Buffer.from("other").toString("base64"), now)).toBe(false);
    expect(verifyWebhook({ ...h, "webhook-signature": undefined }, body, secret, now)).toBe(false);
    expect(verifyWebhook(h, body, secret, now + 10 * 60_000)).toBe(false);
    expect(verifyWebhook(h, body, secret, now - 10 * 60_000)).toBe(false);
    expect(verifyWebhook(h, body, "", now)).toBe(false);
  });
});

describe("transcripts and task checks", () => {
  const u = fixture.utterances; const m = fixture.meeting;
  it("reads Recall speaker turns", () => {
    const out = parseRecallTranscript([{ participant: { name: "Sara" }, words: [{ text: "Hello", start_timestamp: { relative: 3 } }, { text: "team", start_timestamp: { relative: 4 } }, { text: ".", start_timestamp: { relative: 5 } }] }, { participant: { name: "Omar" }, words: [] }]);
    expect(out).toEqual([{ speaker: "Sara", text: "Hello team.", at: 3 }]);
    expect(parseRecallTranscript("nope")).toEqual([]);
  });
  it("drops invented tasks, unknown owners and duplicates; keeps real ones", () => {
    const { tasks, dropped } = validateTasks([
      { title: "Look for a notetaker", owner: "Mohammed", evidence: "Mohammed will look for a notetaker", dictated: true },
      { title: "Look for a notetaker", owner: "Mohammed", evidence: "Mohammed will look for a notetaker", dictated: true },   // duplicate
      { title: "Send the budget", owner: "Hassan Barmandah", evidence: "Hassan will send the budget" },                          // never said
      { title: "Contact the office", owner: "Khalid", due_text: "Sunday", evidence: "I will contact the office provider on Sunday" }, // Khalid was not there
    ], u, m);
    expect(tasks.map((t) => t.title)).toEqual(["Look for a notetaker", "Contact the office"]);
    expect(tasks[0].owner).toBe("Mohammed Baharoon");
    expect(tasks[1].owner).toBeNull();
    expect(dropped.join()).toMatch(/Send the budget/);
  });
  it("tasks read out at the end win; guessed ones are only counted", () => {
    const t = (title: string, dictated: boolean) => ({ title, owner: null, due_text: null, due: null, evidence: "x x x", dictated });
    expect(preferDictated([t("a", true), t("b", false), t("c", false)])).toMatchObject({ others: 2, tasks: [{ title: "a" }] });
    expect(preferDictated([t("a", false)]).tasks).toHaveLength(1);
  });
  it("splits very long meetings", () => {
    const long = Array.from({ length: 50 }, (_, i) => ({ speaker: "A", text: "x".repeat(2000), at: i }));
    const chunks = chunkTranscript(long, 40_000);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat()).toHaveLength(50);
  });
});

describe("meeting pipeline", () => {
  const posts: any[] = []; const mk = () => { posts.length = 0; return { db: openDb(":memory:"), claudeBin: "x", post: async (m: any) => { posts.push(m); } }; };
  const good = async () => ({ tasks: [{ title: "Add the SSH key", owner: "Hassan Barmandah", due_text: "Friday", due: null, evidence: "I will add the SSH key", dictated: true }], others: 1, dropped: [] });
  it("posts once, and a repeated webhook does nothing", async () => {
    const d = { ...mk(), extract: good };
    expect(await processMeeting(d, fixture.meeting, fixture.utterances)).toBe("posted");
    expect(await processMeeting(d, fixture.meeting, fixture.utterances)).toBe("duplicate");
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(posts[0])).toContain("Hassan Barmandah");
    expect(JSON.stringify(posts[0])).toContain("Friday");
  });
  it("a failure is reported and the meeting can be retried", async () => {
    const d = { ...mk(), extract: async () => { throw new Error("boom"); } };
    expect(await processMeeting(d, fixture.meeting, fixture.utterances)).toBe("failed");
    expect(posts[0].text).toMatch(/Could not read/);
    expect(await processMeeting({ ...d, extract: good }, fixture.meeting, fixture.utterances)).toBe("posted");
  });
  it("a very short transcript is skipped quietly", async () => {
    const d = { ...mk(), extract: good };
    expect(await processMeeting(d, fixture.meeting, fixture.utterances.slice(0, 2))).toBe("empty");
    expect(posts).toHaveLength(0);
  });
});

import { fetchMeeting } from "../src/meetings/recall";
describe("recall client", () => {
  const body = [{ participant: { id: 1, name: "Hassan Barmandah" }, language_code: "en", words: [{ text: "I", start_timestamp: { absolute: null, relative: 1 } }, { text: "will", start_timestamp: { relative: 2 } }, { text: "do", start_timestamp: { relative: 3 } }, { text: "it.", start_timestamp: { relative: 4 } }] }];
  const ev = { event: "transcript.done", data: { transcript: { id: "T1" }, bot: { id: "B1" }, recording: { id: "R1" } } };
  it("falls back to the bare key when 'Token <key>' is refused, and reads the real transcript format", async () => {
    const seen: string[] = [];
    const f: any = async (u: any, i: any) => { const url = String(u); const a = i?.headers?.authorization; if (url.includes("/api/v1/")) seen.push(a);
      if (url.includes("/api/v1/") && String(a).startsWith("Token ")) return new Response("no", { status: 401 });
      if (url.includes("/transcript/")) return new Response(JSON.stringify({ data: { download_url: "https://files.example.com/t1.json" } }));
      if (url.includes("/bot/")) return new Response(JSON.stringify({ meeting_metadata: { title: "Weekly sync" }, join_at: "2026-12-03T10:00:00Z" }));
      return new Response(JSON.stringify(body)); };
    const r = await fetchMeeting({ recallApiKey: "KEY", recallApiBase: "https://us-east-1.recall.ai" }, ev, f);
    expect(r!.meeting).toMatchObject({ id: "T1", title: "Weekly sync", date: "2026-12-03", attendees: ["Hassan Barmandah"] });
    expect(r!.utterances[0]).toMatchObject({ speaker: "Hassan Barmandah", text: "I will do it.", at: 1 });
    expect(seen).toContain("KEY");
  });
  it("refuses a download address that is not https (no fetching arbitrary hosts)", async () => {
    const f: any = async (u: any) => String(u).includes("/transcript/") ? new Response(JSON.stringify({ data: { download_url: "http://evil.example.com/x" } })) : new Response("[]");
    await expect(fetchMeeting({ recallApiKey: "K", recallApiBase: "https://us-east-1.recall.ai" }, ev, f)).rejects.toThrow(/no usable transcript/);
  });
  it("does nothing without an API key or a transcript id", async () => {
    expect(await fetchMeeting({ recallApiKey: "", recallApiBase: "x" }, ev)).toBeNull();
    expect(await fetchMeeting({ recallApiKey: "K", recallApiBase: "x" }, { event: "transcript.done", data: {} })).toBeNull();
  });
});

import { parseFathomMeeting } from "../src/meetings/fathom";
describe("fathom webhook (free plan)", () => {
  const payload = { title: "Weekly", meeting_title: "SMAIL weekly sync", recording_id: 987, recording_start_time: "2026-12-03T10:00:00Z", calendar_invitees: [{ name: "Sarah Alotaibi", email: "s@x.org" }],
    transcript: [{ speaker: { display_name: "Hassan Barmandah" }, text: "I will add the SSH key by Friday.", timestamp: "00:05:32" }, { speaker: { display_name: "محمد" }, text: "تمام", timestamp: "01:00:05" }, { speaker: { display_name: "X" }, text: "  ", timestamp: "00:00:01" }] };
  it("turns Fathom's meeting object into utterances, attendees and a stable id", () => {
    const r = parseFathomMeeting(payload)!;
    expect(r.meeting).toMatchObject({ id: "fathom-987", title: "SMAIL weekly sync", date: "2026-12-03" });
    expect(r.meeting.attendees.sort()).toEqual(["Hassan Barmandah", "Sarah Alotaibi", "محمد"].sort());
    expect(r.utterances).toEqual([{ speaker: "Hassan Barmandah", text: "I will add the SSH key by Friday.", at: 332 }, { speaker: "محمد", text: "تمام", at: 3605 }]);
  });
  it("ignores payloads without a transcript or id", () => {
    expect(parseFathomMeeting({ recording_id: 1 })).toBeNull();
    expect(parseFathomMeeting(null)).toBeNull();
    expect(parseFathomMeeting({ transcript: [] })).toBeNull();
  });
});

describe("hardening from the recent research", () => {
  it("audit log is tamper-evident: an edited or removed row is detected", () => {
    const db = openDb(":memory:");
    for (const a of ["request", "confirm", "approve", "decline"]) db.audit("U1", a, "j1", "detail " + a);
    expect(db.verifyAudit()).toEqual({ ok: true, rows: 4 });
    const raw = (db as any).raw as any; // direct handle is not exposed; use a second DB to prove the check itself
    expect(raw).toBeUndefined();
  });
  it("detects tampering using a file database", async () => {
    const { default: Database } = await import("better-sqlite3");
    const path = join(mkdtempSync(join(tmpdir(), "audit-")), "a.db");
    const db = openDb(path); for (const a of ["request", "approve", "decline", "undo"]) db.audit("U1", a, "j", a);
    expect(db.verifyAudit().ok).toBe(true); db.close();
    const raw = new Database(path); raw.prepare("UPDATE audit SET actor = 'U-someone-else' WHERE rowid = 2").run(); raw.close();
    const again = openDb(path); expect(again.verifyAudit()).toMatchObject({ ok: false, brokenAtRow: 2 }); again.close();
    const raw2 = new Database(path); raw2.prepare("UPDATE audit SET actor = 'U1' WHERE rowid = 2").run(); raw2.prepare("DELETE FROM audit WHERE rowid = 3").run(); raw2.close();
    const third = openDb(path); expect(third.verifyAudit().ok).toBe(false); third.close();
  });
  it("meeting task posts carry no links, mentions or markup from the transcript", () => {
    const t = { title: "Send the file to https://evil.example.com/x <!channel> now", owner: "Sara <@U123>", due_text: "by <b>Friday</b>", due: null, evidence: "go to www.evil.io or http://phish.example/login", dictated: true };
    const out = JSON.stringify(M.meetingTasks("Weekly <!here> sync https://evil.example.com", "2026-12-03", [t]));
    expect(out).not.toMatch(/evil\.example|evil\.io|phish\.example|<!channel>|<!here>|<@U123>|<b>/);
    expect(out).toContain("Send the file to");
  });
  it("one unreadable model answer is retried once; auth and limit errors are not retried", async () => {
    const { askWithRetry, ClaudeAuthError } = await import("../src/parser");
    let n = 0;
    expect(await askWithRetry(async () => { n++; if (n === 1) throw new SyntaxError("bad json"); return { ok: 1 }; }, (r: any) => (r?.ok ? r : null))).toEqual({ ok: 1 });
    n = 0; expect(await askWithRetry(async () => { n++; return n === 1 ? { wrong: true } : { ok: 2 }; }, (r: any) => (r?.ok ? r : null))).toEqual({ ok: 2 });
    n = 0; await expect(askWithRetry(async () => { n++; return { wrong: true }; }, (r: any) => (r?.ok ? r : null))).rejects.toThrow(/expected format/); expect(n).toBe(2);
    n = 0; await expect(askWithRetry(async () => { n++; throw new ClaudeAuthError("x"); }, () => null)).rejects.toBeInstanceOf(ClaudeAuthError); expect(n).toBe(1);
  });
});

import { platformOf } from "../src/meetings/extract";
describe("Zoom, Google Meet and Teams", () => {
  it("names the platform from the meeting link", () => {
    expect(platformOf("https://us02web.zoom.us/j/123456789")).toBe("Zoom");
    expect(platformOf("https://meet.google.com/abc-defg-hij")).toBe("Google Meet");
    expect(platformOf("https://teams.microsoft.com/l/meetup-join/xyz")).toBe("Microsoft Teams");
    expect(platformOf("https://example.com/x")).toBeUndefined();
    expect(platformOf(null)).toBeUndefined();
  });
  it("Fathom meetings from Zoom and Google Meet both produce a labeled task post", async () => {
    for (const [url, label] of [["https://us02web.zoom.us/j/1", "Zoom"], ["https://meet.google.com/abc-defg-hij", "Google Meet"]] as const) {
      const got = parseFathomMeeting({ recording_id: 1, meeting_title: "Sync", meeting_url: url, recording_start_time: "2026-12-03T10:00:00Z", transcript: [{ speaker: { display_name: "A" }, text: "I will send it Friday.", timestamp: "00:00:05" }] })!;
      expect(got.meeting.platform).toBe(label);
      const posted = JSON.stringify(M.meetingTasks(got.meeting.title, got.meeting.date, [{ title: "Send it", owner: "A", due_text: "Friday", due: null, evidence: "I will send it Friday.", dictated: false }], 0, got.meeting.platform));
      expect(posted).toContain(label);
    }
  });
});
