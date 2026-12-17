---
name: design-inspiration
description: Visual design research before UI/frontend design work. Look at real examples from scrolltide.co, scrollshaders.com, footer.design, cta.gallery and styles.refero.design, shortlist what to take, and get the owner's decisions before building. Use when a task designs or redesigns a screen, component, motion or visual style.
---

Take inspiration by looking at the examples, not by reading about them. Research compounds: it lives in the project and the next task reuses it.

## 1. Frame
- Read `docs/design-research/` first: `DECISIONS.md` is settled, earlier reports and sheets are reusable. Research only what is still open.
- Write the design question per screen/element (e.g. "Approval sheet: how does approve feel deliberate?"), the platform (native iOS/Android or web) and what is already decided and out of scope.

## 2. Collect every example
Per site, list the whole catalogue from `sitemap.xml` and its listing/filter pages (follow pagination). Prefer the site's own free assets over browser screenshots: they are faster and never hang.

| Site | Free assets that worked |
|---|---|
| cta.gallery | `/cta/<slug>` pages; `og:image` per item; `/mode/dark`, `/categories/*` for tags |
| footer.design | `/sites/<slug>` pages; JSON-LD lists a mobile and a desktop image per item; `/styles/*` for tags |
| scrolltide.co | Listing HTML of `/templates`, `/components`, `/shaders`, `/ui`, `/sections` (items open in modals); per item a poster JPG and preview MP4 |
| scrollshaders.com | Sitemap shader/component/still pages; previews are streaming video, so `--screenshot` may never finish: use longer budgets or drive Chrome over CDP |
| styles.refero.design | `sitemaps/styles.xml`; `og:image` per record; the record's DESIGN.md holds palette roles, type scale, radii, shadows |

- Optional, only when the owner is logged in in their own browser and asks: refero.design screens, mobbin.com. Otherwise note them as gated.
- Save an index per site (`<site>/index.json` or `.tsv`: slug, URL, title, tags, local file) and images under `<site>/img/`.
- Motion: download the free preview video and pull frames with `tools/frames.swift` (e.g. at 12/38/64/90 % of its length). Live pages: `tools/shot.sh` with several virtual-time budgets. App work: also capture a phone viewport (430×932).
- Use headless Google Chrome; headless Brave can hang. A page that stays black or half-painted gets a longer budget, not a skip.
- Count found / captured / failed / gated per site. Never log in, pay, bypass a paywall or call private `/api/` paths. Check `robots.txt`; if it blocks AI crawlers, ask the owner before fetching. Keep parallelism modest (≤ 8).

## 3. View everything
- Contact sheets with `tools/sheet.swift` (ImageIO, no browser): ~20–40 per sheet, dark-mode items first when the target is dark.
- Open and look at every sheet; record how many examples you viewed. For catalogues over ~700, view all relevant categories and a stated random sample of the rest.
- Re-sheet candidates at 2× (zoom sheets) and look at all their frames before judging motion. Anything inferred from stills is marked `[INFERENCE]`.

## 4. Shortlist
`docs/design-research/<site>.md` per site, at most 15 ranked picks:

| # | Example (name + URL) | Local shot | What exactly to take | Target screen / element | Build approach (native or web: APIs, shader, layout) | Effort S/M/L |
|---|---|---|---|---|---|---|

Then: coverage counts and file locations, **Seen but rejected** (categories with the reason), direction-level takeaways, and open questions for the owner. Be concrete: colours, sizes, timings, states, not adjectives.

## 5. Decide with the owner before building
- Build a visual board: `sheets/owner/<n>-<question>.jpg`, one sheet per design question, numbered picks matching the shortlists. Show it to the owner with the open questions.
- Write their answers to `docs/design-research/DECISIONS.md` (dated, one line per decision, citing the source pick). Build only from decided items; anything undecided stays a question.

## Tools
Compile Swift once: `swiftc -O <tool>.swift -o /tmp/<tool>`.
- `skill://design-inspiration/tools/shot.sh`: `shot.sh <url> <out-prefix> [w] [h] [budget-ms…]`, one PNG per budget, killed after `SHOT_TIMEOUT` s (default 180; Chrome can take ~2 min on heavy pages).
- `skill://design-inspiration/tools/sheet.swift`: `sheet <out.jpg> <cols> <thumb-w> <h/w ratio> <img…>`, captioned by file name; reads AVIF/JPEG/PNG/WebP.
- `skill://design-inspiration/tools/frames.swift`: `frames <video> <out-prefix> <t…>`, seconds, or negative for a fraction of the length.
