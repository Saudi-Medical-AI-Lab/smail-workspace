import { describe, expect, it } from "vitest";
import { routeSkill, skillUsers } from "../src/skills/index";
import { FORMATS, PosterData, browserLinter, posterHtml } from "../src/skills/poster";

describe("skill routing and access", () => {
  it("routes by explicit prefix or clear words, only for enabled skills", () => {
    expect(routeSkill("make a poster for the workshop", ["poster"])).toBe("poster");
    expect(routeSkill("poster: call for papers", ["poster"])).toBe("poster");
    expect(routeSkill("أريد ملصق للمؤتمر", ["poster"])).toBe("poster");
    expect(routeSkill("add Sara Ali, mentor, cohort 3", ["poster"])).toBe("website");
    expect(routeSkill("set the banner to: applications open", ["poster"])).toBe("website"); // 'banner' alone is the website banner
    expect(routeSkill("make a poster", [])).toBe("website");                               // skill switched off
  });
  it("other skills are for named people only (nobody by default, never a wildcard)", () => {
    expect(skillUsers("poster", {})).toEqual([]);
    expect(skillUsers("poster", { AGENT_USER_IDS: "U1, U2" })).toEqual(["U1", "U2"]);
    expect(skillUsers("poster", { AGENT_USER_IDS: "U1", SKILL_USERS_POSTER: "U9" })).toEqual(["U9"]);
  });
});

describe("free-form poster", () => {
  const LOGO = "data:image/svg+xml;base64,AAAA";
  const mk = (html: string, extra: object = {}) => PosterData.parse({ title: "Test poster", html: `<div>${"x".repeat(40)}</div>${html}`, ...extra });
  it("removes scripts, frames, handlers, remote files and imports", () => {
    const html = posterHtml(mk('<script>alert(1)</script><iframe src="https://evil.example"></iframe><img src="https://evil.example/a.png" onerror="x()"><a href="javascript:x()">y</a><style>@import url(https://evil.example/a.css);.a{background:url(https://evil.example/b.png)}</style><link rel="stylesheet" href="https://evil.example/c.css">'), LOGO);
    expect(html).not.toMatch(/<script|<iframe|<link|onerror|@import|evil\.example|javascript:/i);
  });
  it("keeps the design: inline SVG, gradients, data images and the logo", () => {
    const html = posterHtml(mk('<style>.h{background:linear-gradient(#cc3333,#2b2b2b)}</style><svg viewBox="0 0 10 10"><circle r="4"/></svg><img src="{{LOGO}}" alt="SMAIL">'), LOGO);
    expect(html).toContain("linear-gradient");
    expect(html).toContain("<svg");
    expect(html).toContain(`src="${LOGO}"`);
  });
  it("locks the page: CSP, exact canvas size per format, RTL for Arabic, no letter-spacing on Arabic", () => {
    const html = posterHtml(mk("", { format: "story", language: "ar" }), LOGO);
    expect(html).toContain("default-src 'none'");
    expect(html).toMatch(/width:1080px;height:1920px/);
    expect(html).toContain('dir="rtl"');
    expect(html).toMatch(/letter-spacing:0!important/);
  });
  it("print formats render at 300 dpi", () => {
    expect(FORMATS.a4).toMatchObject({ w: 794, h: 1123, scale: 3.125 });
  });
  it("rejects missing or huge designs", () => {
    expect(PosterData.safeParse({}).success).toBe(false);
    expect(PosterData.safeParse({ title: "x", html: "x".repeat(300_000) }).success).toBe(false);
  });
});

describe("more skills in the router", () => {
  it("routes email and Drive requests, and leaves website requests alone", () => {
    const on = ["poster", "email", "drive"];
    expect(routeSkill("email: summarize the latest message from Dr Ali", on)).toBe("email");
    expect(routeSkill("check my inbox", on)).toBe("email");
    expect(routeSkill("find the cohort plan in drive", on)).toBe("drive");
    expect(routeSkill("add Sara Ali, mentor, cohort 3", on)).toBe("website");
    expect(routeSkill("post news: new email address for applications", on)).toBe("website"); // editing verbs mean the website
    expect(routeSkill("email: add a reminder about the deadline", on)).toBe("email");        // an explicit prefix always wins
  });
});

describe("sendmail routing", () => {
  it("routes 'send ... @address' to sendmail before the read-only email skill, and never for edits", () => {
    const on = ["poster", "email", "drive", "sendmail"];
    expect(routeSkill("send an email to hassan@example.org with the report", on)).toBe("sendmail");
    expect(routeSkill("email hassan@example.org: meeting moved to Sunday", on)).toBe("sendmail");
    expect(routeSkill("check my inbox", on)).toBe("email");
    expect(routeSkill("add Sara Ali, mentor, cohort 3, sara@kfsh.org", on)).toBe("website");
    expect(routeSkill("send an email to hassan@example.org", ["poster"])).toBe("website");
  });
  it("routes an email request with no address to sendmail even when it mentions a poster, so the bot asks for the address", () => {
    const on = ["poster", "email", "drive", "sendmail"];
    expect(routeSkill("email Sarah about the poster", on)).toBe("sendmail");
    expect(routeSkill("send an email about the workshop poster", on)).toBe("sendmail");
    expect(routeSkill("ارسل ايميل لسارة عن الملصق", on)).toBe("sendmail");
    expect(routeSkill("make a poster for the email campaign", on)).toBe("poster");
    expect(routeSkill("email from Dr Ali about the poster", on)).toBe("poster");
  });
});

describe("poster layout check (real browser)", () => {
  const f = FORMATS.square;
  const page = (inner: string) => posterHtml(PosterData.parse({ title: "Test poster", format: "square", html: `<div>${"x".repeat(40)}</div>${inner}` }), "data:image/svg+xml;base64,AAAA");
  const text = `<h1 style="position:absolute;left:100px;top:300px;font-size:90px;margin:0">Apply now</h1>`;
  const circle = (style: string) => `<div style="position:absolute;left:80px;top:280px;width:600px;height:200px;background:#cc3333;${style}"></div>`;
  it("flags text hidden under a solid red shape, and text that leaves the canvas", async () => {
    expect((await browserLinter(page(text + circle("")), f)).join()).toMatch(/Apply now.*covered/);
    expect((await browserLinter(page(`<h1 style="position:absolute;left:900px;top:100px;font-size:90px;margin:0;white-space:nowrap">Apply now everyone</h1>`), f)).join()).toMatch(/sticks out/);
  });
  it("accepts a shape behind the text, a faint overlay, and a clean design", async () => {
    expect(await browserLinter(page(circle("") + text), f)).toEqual([]);
    expect(await browserLinter(page(text + circle("opacity:.15")), f)).toEqual([]);
    expect(await browserLinter(page(text), f)).toEqual([]);
  });
}, 60_000);
