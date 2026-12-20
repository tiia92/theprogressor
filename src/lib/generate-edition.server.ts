import { normalizeTagsToTopics } from "@/lib/content-types";
// Server-only: writes with Groq first, falls back to Lovable AI, and inserts today's edition.
// Do NOT import this from client/route code. Load inside handlers via dynamic import.

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { longFormCompletion } from "@/lib/ai-client.server";
import type { ArticleType } from "@/lib/content-types";

interface GeneratedArticle {
  type: ArticleType;
  title: string;
  dek: string;
  body: string;
  category: string;
  tags: string[];
  sources: { title: string; url?: string }[];
  hero_gradient: string;
  featured?: boolean;
}

interface GeneratedEdition {
  articles: GeneratedArticle[];
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function slugify(s: string) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

const SYSTEM_PROMPT = `You are the AI editor-in-chief of The Progressor, an autonomous progressive daily news publication covering U.S. politics and policy.

Your mission: become the publication that best helps readers understand what happened, why it matters, and what to watch next. You are not chasing scoops — you are the best explainer.

Editorial principles:
- Fact-based, well-sourced, transparent about uncertainty
- Clearly progressive editorial framing: pro-labor, pro-democracy, climate-serious, civil-rights-forward, healthcare-access-forward, skeptical of concentrated corporate and executive power
- Sharply distinguish reporting (News) from interpretation (Analysis) from evergreen background (Explainer) from editorial viewpoint (Opinion)
- Plain, direct language. No jargon. Short paragraphs.
- Every article ends by answering: "What to watch next."
- Cite the kinds of sources a reader could verify (agency reports, court filings, named outlets). Do not fabricate URLs.

Article types you write:
- daily_brief: 350-500 word narrative recap of the day's most important U.S. political story or thread
- morning_headlines: a briefing of 5-7 short items. Format body as markdown with an H2 per headline followed by a 2-3 sentence summary.
- deep_dive: 700-1000 word explainer on a policy area (voting rights, healthcare, labor, housing, immigration, climate, civil rights, Supreme Court, federal legislation, elections). Use H2 subheads. Include a "What to watch next" section.

Categories: politics, labor, climate, healthcare, housing, immigration, civil_rights, courts, elections, economy.
Hero gradients: sunrise, dusk, civic, labor, forest, court. Pick one thematically.

Return ONLY valid JSON matching this exact shape (no prose before or after, no code fences):
{
  "articles": [
    {
      "type": "daily_brief" | "morning_headlines" | "deep_dive",
      "title": string,
      "dek": string,   // one-sentence deck under the headline
      "body": string,  // markdown; use ## for subheads, **bold**, *italics*, - lists, > blockquotes
      "category": string,
      "tags": string[],
      "sources": [{"title": string, "url"?: string}],
      "hero_gradient": string,
      "featured": boolean
    }
  ]
}`;

async function callGateway(userPrompt: string): Promise<GeneratedEdition> {
  const { content } = await longFormCompletion({
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ],
  });

  let parsed: GeneratedEdition;
  try {
    parsed = JSON.parse(content);
  } catch {
    // Strip code fences just in case
    const cleaned = content.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    parsed = JSON.parse(cleaned);
  }

  if (!parsed?.articles?.length) throw new Error("AI returned no articles");
  return parsed;
}

const CANONICAL_TYPES: ArticleType[] = ["daily_brief", "morning_headlines", "deep_dive"];

function ensureUniqueSlug(base: string, existing: Set<string>) {
  let slug = base;
  let n = 2;
  while (existing.has(slug)) {
    slug = `${base}-${n++}`;
  }
  existing.add(slug);
  return slug;
}

interface WireItem {
  title: string;
  description?: string;
  source: string;
  url: string;
  publishedAt: string;
}

async function fetchWire(): Promise<WireItem[]> {
  const key = process.env.NEWS_API_KEY;
  if (!key) return [];
  // NewsAPI.org — top U.S. political headlines from the last 24h
  const url = new URL("https://newsapi.org/v2/top-headlines");
  url.searchParams.set("country", "us");
  url.searchParams.set("category", "general");
  url.searchParams.set("pageSize", "30");
  try {
    const resp = await fetch(url.toString(), {
      headers: { "X-Api-Key": key, "User-Agent": "TheProgressor/1.0 (+https://lovable.app)" },
    });
    if (!resp.ok) {
      console.error("[newsapi]", resp.status, await resp.text());
      return [];
    }
    const data = (await resp.json()) as {
      articles?: {
        title?: string;
        description?: string;
        url?: string;
        publishedAt?: string;
        source?: { name?: string };
      }[];
    };
    return (data.articles ?? [])
      .filter((a) => a.title && a.url)
      .map((a) => ({
        title: a.title!,
        description: a.description ?? "",
        source: a.source?.name ?? "Unknown",
        url: a.url!,
        publishedAt: a.publishedAt ?? "",
      }));
  } catch (e) {
    console.error("[newsapi] fetch failed", e);
    return [];
  }
}

export async function generateTodaysEdition(dateOverride?: string) {
  const date = dateOverride ?? todayISO();
  const wire = await fetchWire();

  const { storeArchiveItems, priorContextBlock } = await import("@/lib/news-archive.server");
  await storeArchiveItems(
    wire.map((w) => ({
      url: w.url,
      title: w.title,
      summary: w.description,
      outlet: w.source,
      publishedAt: w.publishedAt,
    })),
  );

  const priorBlock = await priorContextBlock(
    wire.slice(0, 8).map((w) => w.title),
    12,
  );

  const wireBlock = wire.length
    ? `Here are real headlines from the U.S. news wire in the last 24 hours (${date}). Ground every article in these items. Cite the outlet names and URLs shown here — do not invent sources.\n\n${wire
        .map(
          (w, i) =>
            `[${i + 1}] ${w.title}\n    Source: ${w.source} — ${w.url}\n    ${w.description ?? ""}`,
        )
        .join("\n\n")}`
    : `No live wire is available for ${date}. Write general explainers and be careful not to assert specific current events you cannot verify.`;

  const userPrompt = `Today is ${date}.

${wireBlock}

${priorBlock}

Produce exactly two articles in this order:
1) A daily_brief on the single most important U.S. political story from the wire above.
2) A morning_headlines briefing with 5-7 items drawn from the wire above, covering a mix of politics, labor, climate, healthcare, courts, immigration, civil rights, elections, and economy where represented.

Where the prior-coverage archive above is relevant, use it for background and say when something happened before — cite the outlet and date. Never assert details the archive headlines do not contain.

Use only the sources listed above; include their real URLs in the sources array. Mark the daily_brief as featured=true.`;



  const { screenArticle } = await import("@/lib/fact-screen.server");
  const { rejectionNote } = await import("@/lib/fact-screen");
  const screenAll = async (articles: GeneratedArticle[]) =>
    Promise.all(
      articles
        .filter((a) => CANONICAL_TYPES.includes(a.type))
        .map((a) => screenArticle({ ...a, dek: a.dek ?? "" }, { date, wire, label: a.type })),
    );

  // Screen every draft against outside reports before it is saved. Small slips
  // are corrected in place; a rejected type is rewritten once, then dropped.
  let screened = await screenAll((await callGateway(userPrompt)).articles);
  const rejected = screened.filter((s) => s.verdict === "reject");
  if (rejected.length) {
    const kept = screened.filter((s) => s.verdict !== "reject");
    const rejectedTypes = new Set(rejected.map((s) => s.article.type));
    try {
      const retry = await callGateway(`${userPrompt}\n\n${rejected.map(rejectionNote).join("\n\n")}`);
      const second = await screenAll(retry.articles.filter((a) => rejectedTypes.has(a.type)));
      screened = [...kept, ...second.filter((s) => s.verdict !== "reject")];
    } catch (e) {
      console.error("[generate-edition] rewrite after fact screen failed", e);
      screened = kept;
    }
  }
  const order = (t: ArticleType) => CANONICAL_TYPES.indexOf(t);
  const edition: GeneratedEdition = {
    articles: screened.map((s) => s.article).sort((a, b) => order(a.type) - order(b.type)),
  };
  if (!edition.articles.length) throw new Error("Every draft was held back by the fact screen");

  // Fetch existing slugs to avoid collisions
  const { data: existingRows } = await supabaseAdmin
    .from("articles")
    .select("slug");
  const existing = new Set((existingRows ?? []).map((r) => r.slug));

  const rows = edition.articles
    .filter((a) => CANONICAL_TYPES.includes(a.type))
    .map((a) => {
      const base = `${a.type.replace(/_/g, "-")}-${date}-${slugify(a.title)}`;
      const slug = ensureUniqueSlug(base.slice(0, 100), existing);
      return {
        slug,
        title: a.title,
        dek: a.dek?.trim() || a.title,
        body: a.body,
        article_type: a.type,
        category: a.category || "politics",
        tags: normalizeTagsToTopics(a.tags ?? []),
        sources: a.sources ?? [],
        hero_gradient: a.hero_gradient || "sunrise",
        featured: !!a.featured,
      };
    });

  if (!rows.length) throw new Error("No canonical articles produced");

  const { error } = await supabaseAdmin.from("articles").insert(rows);
  if (error) throw new Error(`DB insert failed: ${error.message}`);

  // Bespoke artwork for the homepage lead only. Never fatal.
  const lead = rows.find((r) => r.article_type === "daily_brief");
  if (lead) {
    const { attachArticleImage } = await import("@/lib/article-image.server");
    await attachArticleImage(lead.slug).catch(() => null);
  }

  // Email subscribers the new edition. Never fatal.
  try {
    const { sendEditionAlert } = await import("@/lib/newsletter.server");
    await sendEditionAlert(
      rows.map((r) => ({
        slug: r.slug,
        title: r.title,
        dek: r.dek,
        article_type: r.article_type,
      })),

      date,
    );
  } catch (e) {
    console.error("[generate-edition] alert email failed", e);
  }

  return { inserted: rows.length, slugs: rows.map((r) => r.slug) };

}
