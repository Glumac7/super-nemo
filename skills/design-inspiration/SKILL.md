---
name: design-inspiration
description: Visual design research before UI/frontend design work. Look at real examples from scrolltide.co, scrollshaders.com, footer.design, cta.gallery and styles.refero.design, shortlist what to take, and get the owner's decisions before building; a light mode covers small tweaks. Use when a task designs or redesigns a screen, component, motion or visual style.
---

Take inspiration by looking at the examples, not by reading about them. Research compounds: it lives in the project and the next task reuses it.

## 1. Frame
- Read `docs/design-research/` first: `DECISIONS.md` is settled, earlier reports and sheets are reusable. Research only what is still open.
- Write the design question per screen/element (e.g. "Approval sheet: how does approve feel deliberate?"), the platform (native iOS/Android or web) and what is already decided and out of scope.
- Choose **light mode** for one component or a small visual tweak: reuse existing research first, then a small targeted set from the one or two most relevant sites. A short note and only open questions suffice; no full catalogue, sheets of everything, ranked table or owner board required. Use **full mode** for new screens, redesigns or a new visual direction; follow the full steps below.
- These five sites are mainly web. For native app work, say which picks are web patterns being translated, and offer the owner the gated app-screen sources (section 2).
- Before downloading, keep raw images, videos and sheets out of git (a full run took 559 MB): use `.git/info/exclude`, or `git rev-parse --git-path info/exclude` in a worktree. Commit only the `.md` reports unless the owner says otherwise.

## 2. Collect
Full mode: per site, list the whole catalogue from `sitemap.xml` and listing/filter pages (follow pagination). Light mode: collect only the targeted examples. Prefer the site's own free assets over browser screenshots.

| Site | Free assets that worked |
|---|---|
| cta.gallery | `/cta/<slug>` pages; `og:image` per item; `/mode/dark`, `/categories/*` for tags |
| footer.design | `/sites/<slug>` pages; JSON-LD lists a mobile and a desktop image per item; `/styles/*` for tags |
| scrolltide.co | Listing HTML of `/templates`, `/components`, `/shaders`, `/ui`, `/sections` (items open in modals); per item a poster JPG and preview MP4 |
| scrollshaders.com | Shader/component item `og:image`: `https://pub-<id>.r2.dev/p/<name>-v1[-m1].jpg`; replace `.jpg` with `.mp4` for the preview. Match the `og:image` stem in the HTML (also contains related MP4s, sometimes `-sm.mp4`). Stills: only the `og:image` JPG under `/p/s/`. Verified 2026-12-22; all 164 shader/component previews downloaded directly this way. |
| styles.refero.design | `robots.txt` blocks named AI crawlers including ClaudeBot. Ask the owner once per project before fetching; record the answer in `DECISIONS.md` and do not ask again. Without a yes, skip. With permission: `sitemaps/styles.xml`, `og:image` per record; DESIGN.md holds palette roles, type scale, radii, shadows. |

- Gated app-screen sources (mobbin.com, refero.design): use them only in the owner's own logged-in browser and only if they accept the offer. Otherwise note them as gated.
- Full mode: save an index per site (`<site>/index.json` or `.tsv`: slug, URL, title, tags, local file) and images under `<site>/img/`. Light mode: keep sources and local paths in the short note.
- Motion: download the free preview video and pull frames with `tools/frames.swift` (e.g. at 12/38/64/90 % of its length). Live pages: `tools/shot.sh` with several budgets (ms after the page's load event). App work: also capture a phone viewport (430×932).
- Use headless Google Chrome; headless Brave can hang. A page that stays black or half-painted, or fetches content late, gets a longer budget, not a skip.
- Count found / captured / failed / gated per researched site. Never log in, pay, bypass a paywall or call private `/api/` paths. Check `robots.txt`; if it blocks AI crawlers, ask the owner once per project, record the answer in `DECISIONS.md`, and fetch only with a yes. Do not decide permission for the owner. Keep parallelism modest (≤ 8).

## 3. View
Light mode: look at every selected example, directly or on a small sheet. Full mode:
- Contact sheets with `tools/sheet.swift` (ImageIO, no browser): ~20–40 per sheet, dark-mode items first when the target is dark.
- Open and look at every sheet; record how many examples you viewed. For catalogues over ~700, view all relevant categories and a stated random sample of the rest.
- Re-sheet candidates at 2× (zoom sheets).

Both modes: look at a candidate's frames before judging its motion. Anything inferred from stills is marked `[INFERENCE]`.

## 4. Shortlist
Light mode: a short note in `docs/design-research/` with sources, what to take and only open questions. Full mode: `docs/design-research/<site>.md` per site, at most 15 ranked picks:

| # | Example (name + URL) | Local shot | What exactly to take | Target screen / element | Build approach (native or web: APIs, shader, layout) | Effort S/M/L |
|---|---|---|---|---|---|---|

Then: coverage counts and file locations, **Seen but rejected** (categories with the reason), direction-level takeaways, and open questions for the owner. Be concrete: colours, sizes, timings, states, not adjectives.

## 5. Decide with the owner before building
- Full mode: build a visual board, `sheets/owner/<n>-<question>.jpg`, one sheet per design question, numbered picks matching the shortlists. Show it with the open questions. Light mode: show the short note and only open questions; reuse settled decisions, no board required.
- Write their answers to `docs/design-research/DECISIONS.md` (dated, one line per decision, citing the source pick). Build only from decided items; anything undecided stays a question.

## Tools
Compile Swift once: `swiftc -O <tool>.swift -o /tmp/<tool>`. All three exit 0 when everything was written, 1 when something failed (reason on stderr, the rest is still done), 2 on bad arguments. Check the exit code.
- `skill://design-inspiration/tools/shot.sh` (needs `node` ≥ 20; runs `shot.mjs` beside it): `shot.sh <url> <out-prefix> [w=1280] [h=800] [budget-ms…=4000]`, one `<out-prefix>-<budget>.png` per budget at exactly w×h, also below 500 px. A budget is real time after the load event, so CSS, JS and video advance together. Each is stopped after `SHOT_TIMEOUT` s (default 180, including page load; must exceed the budget); `CHROME` overrides the browser binary.
- `skill://design-inspiration/tools/sheet.swift`: `sheet <out.jpg> <cols> <thumb-w> <h/w ratio> <img…>`, captioned by file name; reads AVIF/JPEG/PNG/WebP. An unreadable image becomes a red UNREADABLE cell.
- `skill://design-inspiration/tools/frames.swift`: `frames <video> <out-prefix> <t…>`, seconds, or negative for a fraction of the length (`-0.38`); writes `<out-prefix>-<seconds, 3 decimals>s.jpg`.
