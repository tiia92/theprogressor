// Pure logic for the pre-publish fact screen: prompt building and the
// deterministic application of the screener's verdict. No I/O here.
//
// The screener's only authority is EVIDENCE: reports from outside news outlets
// published in the past year. The site's own AI-written articles are never
// evidence, so an earlier mistake cannot become "established truth".

export interface ScreenDraft {
  title: string;
  dek: string;
  body: string;
}

export interface ScreenEvidence {
  date: string; // YYYY-MM-DD
  outlet: string;
  title: string;
  summary: string;
  url: string;
}

export interface RawIssue {
  find?: unknown;
  replace?: unknown;
  evidence?: unknown;
  severity?: unknown;
  why?: unknown;
}

export interface RawVerdict {
  verdict?: unknown;
  reason?: unknown;
  issues?: unknown;
}

export interface AppliedIssue {
  find: string;
  replace: string;
  evidence: number;
  severity: "minor" | "major";
  why: string;
}

export interface ScreenOutcome<T extends ScreenDraft = ScreenDraft> {
  verdict: "pass" | "corrected" | "reject";
  article: T;
  applied: AppliedIssue[];
  /** Flagged statements that could not be fixed in place. */
  unresolved: AppliedIssue[];
  reason: string;
}

export const SCREEN_SYSTEM_PROMPT = `You are the fact-screening desk of a daily news publication. You check a draft article before it is published.

Your ONLY source of truth is the numbered EVIDENCE list: reports from outside news outlets published within the past 12 months, each with its publication date. Your own memory of who holds an office, which laws are in force, or what is happening now is out of date and must not be used. The draft is never evidence for itself.

Look for statements the evidence shows cannot be true as of today's date:
1. Stale officeholders and titles: the draft presents a person as currently holding a role, while the evidence shows someone else holds it or that the person has left it.
2. Timeline drift: something long finished is presented as happening now, or a date or sequence of events contradicts the dated evidence.
3. Misreported sources: the draft says a cited report states something that the report in the evidence contradicts.

Rules:
- Flag a statement only when a specific evidence item contradicts it, and give that item's number. More recent evidence outweighs older evidence.
- A contradiction can be by clear implication: a recent report that describes another person's administration, term or tenure in a role, or that gives another person that title, shows the draft is wrong to present someone else as the current holder.
- If the evidence is silent on a statement, do not flag it.
- Never flag opinions, arguments, predictions, framing, or tone.
- "find" must be copied character-for-character from the draft: the shortest span that contains the error, at most one sentence.
- "replace" is the smallest edit that makes the span true according to the evidence. Keep the author's wording, voice and length; change nothing else. Use an empty string only when the whole span must go.
- Do not move an unsupported quote or action onto another person: when fixing who holds a role, keep the rest of the sentence only if the evidence is consistent with it; otherwise use an empty "replace".
- "severity" is "major" when the error concerns who currently holds an office or is central to the article's main point; otherwise "minor".
- "verdict" is "reject" only when the article's main premise is contradicted by the evidence so that small edits cannot save it; "corrected" when there are issues to fix; "pass" when there are none.

Return ONLY JSON:
{"verdict":"pass"|"corrected"|"reject","reason":string,"issues":[{"find":string,"replace":string,"evidence":number,"severity":"minor"|"major","why":string}]}`;

export function formatEvidence(evidence: ScreenEvidence[]): string {
  return evidence
    .map(
      (e, i) =>
        `[${i + 1}] (${e.date}) ${e.outlet || "unknown outlet"}: ${e.title}${
          e.summary ? ` — ${e.summary.replace(/\s+/g, " ").slice(0, 220)}` : ""
        }`,
    )
    .join("\n");
}

export function buildScreenPrompt(draft: ScreenDraft, evidence: ScreenEvidence[], date: string) {
  return `Today's date: ${date}

EVIDENCE (outside news reports from the past 12 months):
${formatEvidence(evidence)}

DRAFT TITLE: ${draft.title}
DRAFT DEK: ${draft.dek}
DRAFT BODY:
${draft.body}`;
}

function normalizeIssues(raw: RawVerdict, evidenceCount: number): AppliedIssue[] {
  if (!Array.isArray(raw.issues)) return [];
  const out: AppliedIssue[] = [];
  for (const item of raw.issues as RawIssue[]) {
    if (!item || typeof item !== "object") continue;
    const find = typeof item.find === "string" ? item.find : "";
    const replace = typeof item.replace === "string" ? item.replace : "";
    const evidence = Number(item.evidence);
    // An issue with no real evidence behind it is the screener's memory talking.
    if (!Number.isInteger(evidence) || evidence < 1 || evidence > evidenceCount) continue;
    if (find.trim().length < 4 || find === replace) continue;
    out.push({
      find,
      replace,
      evidence,
      severity: item.severity === "major" ? "major" : "minor",
      why: typeof item.why === "string" ? item.why : "",
    });
  }
  return out;
}

/**
 * Apply the screener's verdict. Small slips are corrected in place; the article
 * is rejected when the screener says its premise is contradicted, or when a
 * major error cannot be fixed in place.
 */
export function applyScreenVerdict<T extends ScreenDraft>(
  draft: T,
  raw: RawVerdict,
  evidenceCount: number,
): ScreenOutcome<T> {
  const issues = normalizeIssues(raw, evidenceCount);
  const reason = typeof raw.reason === "string" ? raw.reason : "";
  let { title, dek, body } = draft;
  const applied: AppliedIssue[] = [];
  const unresolved: AppliedIssue[] = [];

  for (const issue of issues) {
    const tooLong = issue.replace.length > Math.max(issue.find.length * 3, issue.find.length + 300);
    const found = title.includes(issue.find) || dek.includes(issue.find) || body.includes(issue.find);
    if (!found || tooLong) {
      unresolved.push(issue);
      continue;
    }
    title = title.split(issue.find).join(issue.replace);
    dek = dek.split(issue.find).join(issue.replace);
    body = body.split(issue.find).join(issue.replace);
    applied.push(issue);
  }

  // A rejection must rest on at least one evidence-backed issue.
  const rejected =
    (raw.verdict === "reject" && issues.length > 0) ||
    unresolved.some((i) => i.severity === "major") ||
    !title.trim() ||
    !body.trim();

  if (rejected) return { verdict: "reject", article: draft, applied: [], unresolved: issues, reason };
  if (!applied.length) return { verdict: "pass", article: draft, applied, unresolved, reason };
  return {
    verdict: "corrected",
    article: { ...draft, title: title.trim(), dek: dek.trim(), body: body.replace(/[ \t]{2,}/g, " ") },
    applied,
    unresolved,
    reason,
  };
}

/** A short note for a rewrite after a rejection. */
export function rejectionNote(outcome: ScreenOutcome): string {
  const lines = outcome.unresolved
    .slice(0, 6)
    .map((i) => `- "${i.find.slice(0, 160)}" — ${i.why || "contradicted by recent reporting"}`);
  return `A check of the previous draft against real news reports from the past year found statements that cannot be true as of today. Do not repeat them:\n${lines.join("\n")}`;
}
