import { describe, it, expect } from "vitest";
import { applyScreenVerdict } from "./fact-screen";

const draft = {
  title: "Senate advances labor bill",
  dek: "A vote is expected this week.",
  body: "President Biden said Tuesday he would sign the bill. Unions welcomed the vote.",
};

describe("fact screen", () => {
  it("corrects a small slip in place and leaves the rest of the article untouched", () => {
    const out = applyScreenVerdict(
      draft,
      {
        verdict: "corrected",
        issues: [{ find: "President Biden", replace: "President Trump", evidence: 2, severity: "minor", why: "stale" }],
      },
      3,
    );
    expect(out.verdict).toBe("corrected");
    expect(out.article.body).toBe(
      "President Trump said Tuesday he would sign the bill. Unions welcomed the vote.",
    );
    expect(out.article.title).toBe(draft.title);
  });

  it("ignores a flag that cites no outside news report", () => {
    const out = applyScreenVerdict(
      draft,
      {
        verdict: "reject",
        issues: [{ find: "President Biden", replace: "President Trump", evidence: 9, severity: "major", why: "memory" }],
      },
      3,
    );
    expect(out.verdict).toBe("pass");
    expect(out.article).toBe(draft);
  });

  it("holds back an article whose main point is contradicted", () => {
    const out = applyScreenVerdict(
      draft,
      {
        verdict: "reject",
        issues: [{ find: "he would sign the bill", replace: "", evidence: 1, severity: "major", why: "vetoed" }],
      },
      3,
    );
    expect(out.verdict).toBe("reject");
    expect(out.article).toBe(draft);
  });

  it("holds back an article when a major error cannot be fixed in place", () => {
    const out = applyScreenVerdict(
      draft,
      {
        verdict: "corrected",
        issues: [{ find: "text that is not in the draft", replace: "x", evidence: 1, severity: "major", why: "?" }],
      },
      3,
    );
    expect(out.verdict).toBe("reject");
  });
});
