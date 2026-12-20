<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->

- Podcast sponsorship uses a deterministic read in one normalized outline section, with duplicate-mention validation before narration; this prevents independently generated sections from repeating or contradicting the read.
- All editorial and podcast text generation routes through the shared Groq-first completion client with Lovable AI fallback, while images and narration keep their existing media providers; this controls text cost without rewriting editorial prompts or changing media pipelines.
- Every AI-written article passes through the shared fact screen (`screenArticle`) before insert; its evidence is only outside news reports (wire + `news_archive`, past 12 months), never the site's own articles, and its fixes are applied as verbatim find/replace so the writing prompts and style stay untouched.
