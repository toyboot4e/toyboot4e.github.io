# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a static site generator for a Japanese technical devlog. Content is authored in Org Mode (`.org` files) and converted to HTML by a custom TypeScript build (uniorg + tree-sitter + KaTeX, no Emacs). The build is a **Vite project in `builder/`**, bundled by `vite build` into `builder/dist/` and run with bun — so the render imports its CSS modules (`*.module.css`) directly, Vite-scoped.

## Core Commands

### Building and Development
- `just build` - Build the devlog into `out/`. Bundles the builder
  (`vite build`, skipped when `dist/` is fresh) and runs `bun dist/main.js`: builds assets (`src/assets.ts`), then
  renders `.org` → HTML and bakes tree-sitter/KaTeX/link-cards in one pass
  (`builder/src/render.tsx` + `builder/src/bake.ts`), in-process, no separate
  format step. This is what nix/CI ship. `BUILD_PROF=1` prints phase timings.
- `just test` - Run the render/bake goldens + behavior tests with **vitest**
  (`cd builder && vitest run`); `just test-update` regenerates goldens.
- `just fmt` - Format `builder/` and the browser scripts `src/style/*.ts` with
  oxfmt (120 cols; `--check` to verify).
  Hand-aligned tables (key layouts, tag sets) carry `// oxfmt-ignore`.
- `just css-types` - Regenerate `builder/src/styles/*.module.d.css.ts` from
  Vite's own CSS-module class maps (committed; the pre-commit hook fails the
  commit while they are stale, `hk fix` regenerates them). They make a typo'd
  class a `tsc` error.
- `just lint` - oxlint (`builder/.oxlintrc.json`: every category, type-aware)
  + strict `tsc`, over `builder/` and `src/style/*.ts` (browser scripts, own
  `tsconfig.json`; each bundled by rolldown as an IIFE into `*.min.js`). The
  same checks run as the git pre-commit hook (jdx/hk, `hk.pkl`, check only; installed by `nix develop`; `hk check --all` / `hk fix --all` by hand). Rules that ban language features or contradict each other are
  off, each with its reason in the config. vitest runs on **node** but the build
  ships on **bun**, so after touching regexes diff the real `just build` output:
  bun (JSC) drops backreference matches on non-ASCII input under the `u` flag.
- `just clean` - Clean `out/`
- `just watch` - Watch `src/` and run the fast warm `build` on change (release
  only; drafts are skipped). Also serves `out/` on port 8080 with **Vite-style
  live reload**: the browser refreshes the instant a rebuild lands (CSS edits
  hot-swap without navigating; a body-only edit reloads just the tab on that
  page). Builder-source edits (`builder/src`, `grammars`, configs) can't apply
  warm, so the daemon exits 75 and the recipe loop restarts it with a fresh full
  build; the browser reloads when its SSE channel reconnects. The reload client
  is injected at serve time only (SSE on
  `/__livereload`), so `out/` stays the byte-exact release output. `DEV_PORT=0`
  disables the server (preview with `just serve` instead);
  `builder/src/dev-server.ts` is the server.
- `just serve` - Start HTTP server on port 8080 to preview `out/` (plain static,
  no live reload — for inspecting the exact release output)

### Processing
- `just linkcards` - Fetch OGP metadata for `[[card:URL]]` links into
  `linkcard-cache.json` (committed). `--force` refreshes all (use to pick up
  changed remote metadata); pass URLs to fetch only those. `just build` already
  runs this best-effort (`just watch` too, at startup and when a save adds or
  removes a card URL), so you rarely call it directly — but `--force` and the
  initial fetch when offline-building still need it. The hermetic nix/CI build
  only *reads* the cache (no network), so the cache must be committed.
- `just mermaid` - Render `#+BEGIN_SRC mermaid` blocks to an SVG (default theme) in
  `src/img/mermaid/`, named by a hash of the source (gitignored), with `mmdc` from
  `PATH` (mermaid-cli; uses the installed Chrome on macOS). Prunes unreferenced
  ones; `--force` re-renders all. `just build` (so nix/CI too, with the flake's
  `mmdc`, Chromium and fonts) runs it best-effort; `just watch` doesn't, so run it
  and re-save the article. A missing diagram shows its source and fails `--strict`.

### Accessibility
- `just a11y` - **The a11y gate.** axe-core over every built page in *both*
  themes, in headless Chromium; groups violations by rule, exits non-zero on a
  serious+ finding. `--sample` for a fast representative slice, `--all` to add
  advisory best-practice rules, or pass page paths. (Lighthouse's `just audit`
  only samples one page and a subset of the rules — it is not the gate.)
- `just a11y-tree [page]` - The accessibility tree in reading order (roles,
  accessible names, heading levels) — what a screen reader is actually handed.
  `--flat` prints it as an announcement sequence instead (`"<name>", <role>`,
  list counts, heading levels); unnamed controls show as `(UNNAMED)`, and the
  output diffs cleanly between builds.
  Read this before/after any markup change: it catches unnamed landmarks, runs of
  links with no list around them and unannounceable headings, none of which are
  rule violations.
- `just a11y-tab [page]` - Tab order, accessible names and focus rings.
- `just a11y-contrast` - One row per `hl-*` bucket with its measured ratio per
  theme, alpha washes composited. **Run after touching either `.hl` palette.**
- Tooling lives in `scripts/a11y/` with its *own* `package.json` (axe-core +
  puppeteer-core), deliberately outside `builder/` so the hermetic nix build's
  pinned `node_modules` is untouched. `scripts/a11y/README.md` documents all of
  it plus how to test with a real screen reader (Orca/NVDA/VoiceOver).
- Don't rebuild while a scan runs — the scanner reads `out/` off disk and a
  half-written page reports bogus `html-has-lang` / `document-title` failures.

### Nix Build
- `nix build` - Build the shipped site using Nix flakes
- `nix develop` - Dev shell with all deps

## Architecture

### Build Flow (the `builder/` Vite project, bundled and run under bun)
1. **Content**: Articles written in Org Mode format in `src/`
2. **Assets**: `builder/src/assets.ts` builds the CSS modules into
   `components.min.css` (Vite, same `generateScopedName` the render uses) and
   minifies/bundles the rest (lightningcss for CSS, rolldown for browser TS).
3. **Orchestrate**: `builder/src/build.ts` lists sources and assembles the index
   + tag pages from the rendered metadata; `builder/src/main.ts` is the CLI entry.
4. **Render**: each `.org` is parsed with uniorg and rendered to page HTML
   (`builder/src/render.tsx`: uniorg2rehype + custom handlers + rehype-katex).
   Sharded across parallel `bun dist/render-shard.js` child processes, each with
   one warm tree-sitter/uniorg setup, overlapped with the asset/static/KaTeX copies.
5. **Bake**: the same pass bakes tree-sitter highlighting + KaTeX + `[[card:URL]]`
   cards in-process (`builder/src/bake.ts` + `builder/src/highlight.ts`),
   stamping a `<!--pp-->` sentinel.
6. **Static**: `html/js/css/png/...` (excluding `ltximg/`) copied from `src/`,
   concurrently with the render. Every video also gets a generated poster,
   its last frame (`<stem>.poster.webp`, ffmpeg; `makePoster` in `build.ts`),
   which a bare video link references automatically (`#+ATTR_HTML: :poster`
   overrides it). Output: static files in `out/`.

Strict mode (`CI=1` / `--strict`) fails on unknown languages / KaTeX errors /
uncached cards.

### Key Files and Directories
- `builder/` - the Vite project: `vite.config.ts` (CSS-module scoping + JSX `h`
  factory), `vitest.config.ts`, `config-shared.ts`, `package.json`/`node_modules`
- `builder/src/main.ts` - CLI entry; `build.ts` - orchestration + helpers
- `builder/src/render.tsx` - org → page HTML; imports `./styles/*.module.css` directly
- `builder/src/lang.ts` - root (EN) / `/ja/` / `/en/` path mapping, counterpart lookup
- `builder/src/bake.ts` / `bake-util.ts` - KaTeX/card bake engine; `highlight.ts` - tree-sitter engine
- `builder/grammars/` - vendored grammar `wasm/` + `queries/` (+ `vendor.sh`); see its README
- `builder/src/assets.ts` - builds `components.min.css` + minifies/bundles assets
- `builder/src/styles/*.module.css` - scoped CSS modules (Vite resolves them)
- `builder/src/html.ts` - tiny JSX-to-string runtime (`h`/`Fragment`/`raw`)
- `builder/test/` - vitest goldens (`golden/`) + fixtures (`fixtures/`)
- `builder/src/fetch-linkcards.ts` - Bun OGP scraper (offline) -> `linkcard-cache.json`
- `builder/src/render-mermaid.ts` - `mmdc` runner -> `src/img/mermaid/*.svg`; `mermaid.ts` - file lookup for the bake
- `linkcard-cache.json` - Committed OGP metadata for `[[card:URL]]` links
- `src/` - Source Org files (articles and pages); `src/style/` - global CSS + browser TS
- `src/tags/` - Auto-generated tag pages
- `out/` - Generated HTML output

### Custom Org Blocks
The build system supports these custom blocks:
- `#+BEGIN_DETAILS` / `#+END_DETAILS` - Collapsible details sections
- `#+BEGIN_YARUO` / `#+END_YARUO` - Special formatting for character dialogue
- `#+BEGIN_STENO` / `#+END_STENO` - Steno chord chart (the `uni-v4` keyboard
  layout; body = `/`-separated strokes like `KAT/-S`)
- `#+BEGIN_KEYBOARD <layout>` / `#+END_KEYBOARD` - Keyboard chart with
  highlighted keys (`builder/src/keyboard.tsx`). Layouts: `uni-v4` (steno
  stroke body, same as STENO) and `qwerty-24` (two qwerty rows + 4 thumb keys;
  body lines are case-sensitive key specs — lowercase letters, uppercase
  `A`/`S`/`J`/`E` = Alphabet / Space / Japanese / Enter thumb keys; the IME
  keys show text labels "A" / "あ", Space/Enter are Lucide icons; e.g. `qzyAS`
  highlights q, z, y, Alphabet, Space; one chart per line), `tiny-18`
  (k3peta's Tiny 18 default layer, explicitly placed keys with stagger; 17
  lowercase letters + uppercase `E` = Enter), `leversteno` (stenotype
  layout: one-piece number bar, tall `*` keys, A O / E U vowels; steno stroke
  body like STENO), `piano` (Ben Vallack's Piano: tiny-18 shape, 14 letters +
  wide `S` = Space / `A` = α thumb keys), `taipo` (right-hand half: i n s r /
  e t o a + `I`/`O` = inner/outer thumb), `asetniop` (a s e t | n i o p +
  `^` = Shift, `S` =
  Space) and `artsey` (right-handed 2x4: a r t s / e y i o; ardux shares
  this base grid). Unknown layout/key fails the build.

### Link Cards
`[[card:https://example.com]]` (a custom Org link type, registered in
`builder/src/render.tsx` via uniorg's `linkTypes`) renders a rich preview. Two
kinds, chosen by URL:
- **OGP card** — title / description / image / favicon scraped from the page.
- **GitHub code embed** — a blob permalink *with a line range*
  (`github.com/owner/repo/blob/<sha>/file#L10-L20`) embeds the actual source
  lines, tree-sitter-highlighted (same theme as the rest of the site) with a
  line-number gutter that starts at the real source line. Use a commit-SHA
  permalink (`y` on GitHub) for reproducibility. Without a line range it's just an
  OGP card.

Because the build is offline/hermetic (nix/CI sandbox has no network), metadata
is fetched **ahead of time** by `builder/src/fetch-linkcards.ts` (`just linkcards`)
into the committed `linkcard-cache.json`; `builder/src/bake.ts` bakes the card
HTML from that cache. A URL absent from the cache degrades to a plain link and
fails the build under `--strict` (CI/nix), so the cache must be committed
alongside the article.

### Header & Footer Icons
The header nav and footer links carry small inline-SVG icons (no icon font, no
runtime JS, no extra requests — keeps the build hermetic/offline). Each icon uses
`currentColor` and `1em` sizing, so it inherits the link colour, the accent
colour on hover, and works in both themes.

The SVG markup **lives inline as JSX in the `HEADER` / `FOOTER` constants in
`builder/src/render.tsx`** (a shared `NavIcon` component wraps the `<svg>`) —
there are no separate asset files. Alignment is CSS only (`.nav-icon`, the
`header > nav a` / `footer > div a` flex rules in `style.css`).

All icons are [Lucide](https://lucide.dev) (license ISC), stroked multi-`<path>`
(`viewBox="0 0 24 24"`, `fill=none`, `stroke=currentColor`, `stroke-width=2`,
round caps). We deliberately **do not** use the real GitHub/Qiita/Zenn brand
logos: their brand guidelines forbid recolouring, and we tint every icon with
`currentColor` + hover accent. So the external links use generic semantic
stand-ins (the text label carries the brand name): GitHub = `git-branch` (code
repo), Qiita = `newspaper` (articles), Zenn = `book-open` (books). Home = house,
AtCoder = trophy (also a stand-in — AtCoder has no official icon). The same
`git-branch` stand-in is reused for the GitHub code-embed link-card header
(`gh-embed-icon` in `build/bake.ts`).

To add/refresh one: `curl` the raw SVG
(`raw.githubusercontent.com/lucide-icons/lucide/main/icons/<name>.svg`) and paste
the `<svg>` (with `class="nav-icon"`) inline into the `HEADER` / `FOOTER` JSX (or
wrap its `<path>`s in `<NavIcon>`). Keep external-site links to generic icons, not
the destination's trademarked logo.

### CSS Modules
Component styles live in `builder/src/styles/*.module.css` (article-card,
keyboard, toc). `render.tsx` imports them directly (`import card from
"./styles/article-card.module.css"`) and Vite returns the scoped class map,
typed by the generated `*.module.d.css.ts` beside it (`just css-types`).
`generateScopedName` (`builder/config-shared.ts`) is deterministic and hash-free
(`article-card.module.css` class `articleCard` -> `article-card_articleCard`), so
the render and the CSS build (`assets.ts` -> `components.min.css`) agree on names.
Disco/theme rules in a module use `:global()` for ancestor classes. The remaining
global CSS stays in `src/style/style.css`.

### Dependencies
- **Build tooling** (in `builder/`): `vite` (bundles the build, resolving CSS
  modules), `vite-node` (only the `just watch` daemon, which imports the render
  from source), `rolldown` + `lightningcss` (Vite's own bundler / CSS minifier,
  used directly to bundle browser TS / minify plain CSS), `vitest` (tests). Bun
  runs the bundle, `assets.ts` and `fetch-linkcards.ts`; recipes go through
  `builder/package.json` scripts (`bun run <script>`).
- **Installing**: **pnpm** only (in the devShell), never `bun install` / `npm`.
  `builder/pnpm-lock.yaml` is also what nix vendors (`fetchPnpmDeps` in
  `flake.nix`): after changing deps, run `pnpm install` in `builder/` and
  refresh the hash there. pnpm is strict, so an import of an undeclared
  (transitive) package fails instead of silently working.
- **Node deps**: `web-tree-sitter`, `katex`, `linkedom`, `uniorg` (render/bake)
- **Frontend**: Simple.css, custom fonts, `katex.min.css` (no runtime highlighter/MathJax)

## Development Notes

### Content Structure
- Articles use Org Mode with custom metadata headers
- Automatic sitemap generation from org file metadata  
- Tag system with automatic tag page generation
- Japanese language support with proper HTML lang attributes

### Syntax Highlighting
All at build time, by **tree-sitter** via `web-tree-sitter`
(`builder/src/highlight.ts`; replaced Shiki — parses a string, no DOM). It
implements the **official `tree-sitter-highlight` algorithm** (the one Helix /
GitHub use), NOT a naive pass — this is what makes highlighting *semantic*:
- **last-pattern-wins** precedence (curated queries put generic captures first,
  specific ones later to override);
- **locals**: a `@local.reference` reuses its `@local.definition`'s highlight, so
  real local variables aren't mislabeled by broad fallback patterns (e.g. a
  haskell function name is coloured as a function, a bound var stays plain);
- **injections**: a sub-region is re-highlighted with another grammar (makefile
  recipe → bash, markdown → markdown_inline, fenced code → its language).
Nesting resolves by painting larger ranges first so inner nodes win. `render.tsx`
emits each code block as raw text on `<code class="language-XX">` + opt-in
metadata; `bake.ts` feeds that to `highlight()` and swaps in the `<pre
class="hl">`. Capture names → `hl-<bucket>` CSS classes via `CLASS_TABLE`. Features:
- **Dual theme** (mandatory light/dark): CLASS-based. `style.css` defines an `.hl`
  palette of CSS variables (`--c-kw`, `--c-str`, …) rebound per theme via
  `[data-theme]` + `prefers-color-scheme`. Palette = sonokai (dark) + One Light
  (light) — swap the two `.hl` blocks in `style.css` to restyle everything.
  Both palettes are **contrast-corrected**: every entry clears 4.5:1 (WCAG 1.4.3)
  against the *lightest/darkest* background it can land on — not just the plain
  code background, but also the alpha washes a coderef line and a `diff` added
  line lay over it. Stock One Light fails this badly (comments 2.4:1). After any
  palette edit run `just a11y-contrast`, which composites those washes.
- **Keyboard access**: `bakeDocument` gives every `<pre>` `tabindex="0"`
  (`focusableScrollBlocks`), because simple.css makes them all scroll containers
  and a mouse-less user otherwise can't reach past the right edge (WCAG 2.1.1).
  Keyed off the element, not the emitting code path, so a new kind of `<pre>`
  can't miss it. Deliberately NOT measured in the browser at runtime — see
  `scripts/a11y/README.md` ("Where axe over-reports").
- **Line numbers**: opt-in per block via org's `-n`/`+n` switch; a CSS counter on
  the `.line` spans (also on GitHub code-embeds, starting at the source line).
- **diff-`<lang>`**: strip the +/- column, highlight the body as `<lang>`, mark
  `.line.diff.add`/`.remove`. **Coderefs**: `(ref:label)` → the line becomes an
  `<a class="line coderef-off">` and the label span gets `coderef-anchor`.
- **Languages**: each needs a vendored `grammars/wasm/<id>.wasm` + Helix-sourced
  `grammars/queries/<id>.{scm,locals.scm,injections.scm}` — **add one with
  `grammars/vendor.sh`** (see its README), then map the org token in `ALIAS` in
  `highlight.ts`; otherwise strict CI fails on the unknown tag.
  `ditaa`/`plantuml` have no grammar and render as plain text. Helix's thin
  js/ts/tsx (and cpp) queries use `; inherits:` to pull in shared base query sets
  (`ecma`/`_javascript`/`_typescript`/`_jsx`, grammar-less) — `highlight.ts`'s
  `readQuery` resolves that, so those bases must be vendored too or js/ts/tsx
  highlight almost nothing (with no build error).

### Languages (EN/JA)
English is the default at the root URLs; Japanese ships under `/ja/`
(`builder/src/lang.ts` maps paths). Every source names its language:
`<name>.ja.org` ships at `/ja/<name>.html`, and an English translation
`<name>.en.org` beside it ships at `/<name>.html`; a bare `.org` fails the
build. Org links may name either (`[[./x.ja.org]]`): they resolve to `x` in
the current language tree. Every root page is
also written byte-identical under `/en/`; English pages carry a `canonical`
to their root URL, so the copies defer to it. The root index and tags list
translated articles only. Every untranslated Japanese article still gets a
root stand-in (Japanese body, English chrome, a notice, `canonical` -> its
`/ja/` page), so the language switch and pre-`/ja/` URLs never 404; it is
baked from the Japanese page's already-baked `#content` (`render-bake.ts`).
Relative asset URLs (and links to static `.html` in `src/`) are pinned to
absolute since `/ja/` and `/en/` sit a directory deeper. Real pairs get
`hreflang` alternates (`x-default` = English). The root index alone (not its
`/en/` copy) redirects `ja` browsers to `/ja/` (skipped for bots/headless,
overridden by the EN/JA switches' stored `toybeam-lang`). The watch daemon
re-renders the counterpart after any `.org` change.

### Build Modes
- **Release (the only mode)**: `just build` renders `src/` only and skips
  `#+DRAFT` articles. There is no draft build path.

The build is split across `builder/src/build.ts` (orchestration) +
`builder/src/render.tsx` (org → HTML) + `builder/src/bake.ts` + `highlight.ts` (tree-sitter/KaTeX/cards).