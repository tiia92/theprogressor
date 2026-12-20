// Server-only: pre-publish fact screen. Checks a draft against outside news
// reports from the past 12 months (today's wire plus the news archive) and
// never against the site's own articles.

import { chatCompletion, longFormCompletion, parseJsonContent } from "@/lib/ai-client.server";
import {
  SCREEN_SYSTEM_PROMPT,
  applyScreenVerdict,
  buildScreenPrompt,
  type RawVerdict,
  type ScreenDraft,
  type ScreenEvidence,
  type ScreenOutcome,
} from "@/lib/fact-screen";

export interface ScreenWireItem {
  title: string;
  description?: string | null;
  source?: string | null;
  url?: string | null;
  publishedAt?: string | null;
}

const MAX_EVIDENCE = 45;

const QUERY_SYSTEM_PROMPT = `You prepare archive searches for a news fact-checker. Read the draft and list what must be looked up in a news archive to verify it: every person presented as currently holding an office or job, and every law, court case, agency action or event presented as current or recent.

For each, give 1-3 short search terms: the person's full name, the office or title on its own (for example "president", "Speaker of the House", "Nvidia CEO"), and the name of the law, case or event. At most 8 lookups.

Return ONLY JSON: {"lookups": [[string, ...], ...]}`;

async function archiveLookups(draft: ScreenDraft): Promise<string[][]> {
  const { content } = await chatCompletion({
    messages: [
      { role: "system", content: QUERY_SYSTEM_PROMPT },
      { role: "user", content: `${draft.title}\n${draft.dek}\n\n${draft.body.slice(0, 7000)}` },
    ],
  });
  const parsed = parseJsonContent<{ lookups?: unknown }>(content);
  if (!Array.isArray(parsed.lookups)) return [];
  return parsed.lookups
    .filter((l): l is unknown[] => Array.isArray(l))
    .map((l) => l.filter((t): t is string => typeof t === "string" && t.trim().length > 2).slice(0, 3))
    .filter((l) => l.length > 0)
    .slice(0, 8);
}

export async function gatherEvidence(
  draft: ScreenDraft,
  date: string,
  wire: ScreenWireItem[],
): Promise<ScreenEvidence[]> {
  const evidence: ScreenEvidence[] = [];
  const seen = new Set<string>();
  const add = (e: ScreenEvidence) => {
    const key = e.url || `${e.outlet}:${e.title}`;
    if (seen.has(key) || evidence.length >= MAX_EVIDENCE) return;
    seen.add(key);
    evidence.push(e);
  };

  for (const w of wire.slice(0, 15)) {
    if (!w.title) continue;
    add({
      date: (w.publishedAt || date).slice(0, 10),
      outlet: w.source ?? "",
      title: w.title,
      summary: w.description ?? "",
      url: w.url ?? "",
    });
  }

  const lookups = await archiveLookups(draft).catch((e) => {
    console.error("[fact-screen] lookup planning failed", e);
    return [] as string[][];
  });
  if (lookups.length) {
    const { lookupPriorCoverage } = await import("@/lib/news-archive.server");
    const before = new Date(`${date}T23:59:59Z`);
    const beforeIso = Number.isFinite(before.getTime()) ? before.toISOString() : new Date().toISOString();
    const results = await Promise.all(
      lookups.map((terms) => lookupPriorCoverage({ terms, limit: 5, years: 1, before: beforeIso })),
    );
    for (const rows of results) {
      for (const r of rows) {
        add({
          date: r.published_at.slice(0, 10),
          outlet: r.outlet,
          title: r.title,
          summary: r.summary,
          url: r.url,
        });
      }
    }
  }
  return evidence;
}

/**
 * Screen one draft. Never throws: if the screen itself cannot run, the draft
 * passes unchanged so a provider outage cannot stop the daily edition.
 */
export async function screenArticle<T extends ScreenDraft>(
  draft: T,
  opts: { date: string; wire?: ScreenWireItem[]; label?: string },
): Promise<ScreenOutcome<T>> {
  const pass: ScreenOutcome<T> = { verdict: "pass", article: draft, applied: [], unresolved: [], reason: "" };
  const label = opts.label ?? draft.title.slice(0, 60);
  try {
    if (!draft.body?.trim()) return pass;
    const evidence = await gatherEvidence(draft, opts.date, opts.wire ?? []);
    if (!evidence.length) {
      console.warn(`[fact-screen] no outside evidence for "${label}"; published unscreened`);
      return pass;
    }
    const { content } = await longFormCompletion({
      messages: [
        { role: "system", content: SCREEN_SYSTEM_PROMPT },
        { role: "user", content: buildScreenPrompt(draft, evidence, opts.date) },
      ],
      json: true,
    });
    const outcome = applyScreenVerdict(draft, parseJsonContent<RawVerdict>(content), evidence.length);
    if (outcome.verdict !== "pass") {
      console.warn(
        `[fact-screen] ${outcome.verdict} "${label}": ${JSON.stringify(
          (outcome.verdict === "reject" ? outcome.unresolved : outcome.applied).map((i) => ({
            find: i.find.slice(0, 120),
            replace: i.replace.slice(0, 120),
            source: evidence[i.evidence - 1]?.url ?? "",
            why: i.why.slice(0, 160),
          })),
        )}`,
      );
    }
    return outcome;
  } catch (e) {
    console.error(`[fact-screen] screen failed for "${label}"; published unscreened`, e);
    return pass;
  }
}
