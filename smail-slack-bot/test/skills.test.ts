import { describe, expect, it } from "vitest";
import { routeSkill, skillUsers } from "../src/skills/index";
import { PosterData, posterHtml } from "../src/skills/poster";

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

describe("poster template", () => {
  it("escapes every piece of text and loads nothing from the network", () => {
    const d = PosterData.parse({ headline: '<script>alert(1)</script> "x"', subheadline: "<img src=http://evil.example/x>", details: ["<b>bold</b>"], date: "<i>d</i>", place: "&", footer: "<a href=x>f</a>" });
    const html = posterHtml(d, "data:image/svg+xml;base64,AAAA");
    expect(html).not.toMatch(/<script|<img src=http|<b>|<i>|<a href/);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toMatch(/<link|@import|url\(|src="https?:/i); // text may show a URL, but nothing is fetched
  });
  it("Arabic posters are right-to-left", () => {
    const html = posterHtml(PosterData.parse({ headline: "ورشة عمل", language: "ar" }), "data:image/svg+xml;base64,AAAA");
    expect(html).toContain('dir="rtl"');
  });
  it("rejects missing or oversized headlines", () => {
    expect(PosterData.safeParse({}).success).toBe(false);
    expect(PosterData.safeParse({ headline: "x".repeat(200) }).success).toBe(false);
  });
});
