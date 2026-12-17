// Component-level tests for the bun render+bake. Instead of pinning whole pages
// (which are dominated by repeated chrome -- header/footer/<head>), we:
//   1. golden ONLY the rendered org body (#content) per fixture, so the snapshot
//      is just what the fixture exercises;
//   2. assert the page shell (chrome) once; and
//   3. assert specific behaviors (coderefs, caption numbering, cards, titles, …)
//      on tiny inline inputs.
//
// Regenerate the body goldens after an intentional change:
//   UPDATE_GOLDEN=1 bun test
import { test, expect } from "vitest";
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { renderAndBake } from "../src/render-bake.ts";
import { getStats, resetStats } from "../src/bake.ts";
import { findDiagram, mermaidFile } from "../src/mermaid.ts";
import { buildIndexHtml, buildTagHtml, renderArticle, type Meta } from "../src/render.tsx";
import toc from "../src/styles/toc.module.css";
import card from "../src/styles/article-card.module.css";

const HERE = import.meta.dirname;
const FIX = join(HERE, "fixtures");
const GOLD = join(HERE, "golden");
const UPDATE = Boolean(process.env.UPDATE_GOLDEN);

// The rendered org body only -- the page chrome lives in the shell test below.
const contentOf = (html: string): string => parseHTML(html).document.querySelector("#content")?.innerHTML ?? "";
// `#main` inner minus the title block -- for the index/tag listing pages.
const mainOf = (html: string): string => parseHTML(html).document.querySelector("#main")?.innerHTML ?? "";

async function golden(name: string, actual: string): Promise<void> {
  const file = join(GOLD, name);
  if (UPDATE) {
    await mkdir(GOLD, { recursive: true });
    await writeFile(file, actual);
    return;
  }
  let expected: string;
  try {
    expected = await readFile(file, "utf8");
  } catch {
    throw new Error(`missing golden '${name}' -- run \`UPDATE_GOLDEN=1 bun test\``);
  }

  expect(actual).toBe(expected);
}

const bake = async (name: string, org: string): Promise<string> => {
  const r = await renderAndBake(name, org);
  return r.out;
};

// --- 1. body-fragment goldens (one per fixture) ----------------------------
const entries = await readdir(FIX);
const fixtures = entries.filter((f) => f.endsWith(".ja.org")).toSorted();
const baked = await Promise.all(
  fixtures.map(async (fx) => ({ fx, r: await renderAndBake(fx, await readFile(join(FIX, fx), "utf8")) })),
);
const metas: Meta[] = baked.map((b) => b.r.meta);
const allTags = [...new Set(metas.flatMap((m) => m.tags))].toSorted();

test.each(baked)("body: $fx", async ({ fx, r }) => {
  await golden(fx.replace(/\.ja\.org$/u, ".body.html"), contentOf(r.out));
});

test("index listing", async () => {
  await golden("index.main.html", mainOf(buildIndexHtml(metas, [], allTags)));
});

test("tag listing", async () => {
  const [tag = ""] = allTags;
  await golden(
    "tag.main.html",
    mainOf(
      buildTagHtml(
        tag,
        metas.filter((m) => m.tags.includes(tag)),
        allTags,
      ),
    ),
  );
});

// --- 2. page shell (chrome), asserted once ---------------------------------
test("page shell", async () => {
  const out = await bake("x.ja.org", "#+TITLE: Hi\nbody\n");

  expect(out).toMatch(/^<!DOCTYPE html>/u);
  expect(out).toContain('<html lang="ja">');
  expect(out).toContain('<link rel="stylesheet" href="/style/components.min.css">');
  expect(out).toContain('<header role="banner">');
  expect(out).toContain('<footer role="contentinfo">');
  expect(out).toContain(`<nav id="toc" class="${toc.toc}" aria-label="目次"></nav>`); // empty ToC (no headings)
  expect(out).not.toContain("toc.min.js"); // no scrollspy when there's no ToC
  expect(out).toContain("<!--pp-->"); // bake sentinel
});

test("toc: static list from headings, scrollspy shipped only when present", async () => {
  const out = await bake("t.ja.org", "* First\nbody\n** Nested\nmore\n* Second\n");

  // org level-1 headline -> h2, level-2 -> h3; flat list, indent via scoped class
  expect(out).toContain(`<nav id="toc" class="${toc.toc}" aria-label="目次"><ul class="${toc.tocList}">`);
  expect(out).toContain(`<a class="${toc.tocLink} ${toc.nodeH2}" href="#First">First</a>`);
  expect(out).toContain(`<a class="${toc.tocLink} ${toc.nodeH3}" href="#Nested">Nested</a>`);
  expect(out).toContain(`<a class="${toc.tocLink} ${toc.nodeH2}" href="#Second">Second</a>`);
  expect(out).toContain('defer src="/style/toc.min.js"'); // scrollspy shipped
});

test("toc: entries keep the headline's inline markup", async () => {
  const out = await bake("t.ja.org", "* =Vec<T>= and *bold*\nbody\n");
  const start = out.indexOf('<nav id="toc"');
  const nav = out.slice(start, out.indexOf("</nav>", start));

  expect(nav).toContain(
    `href="#Vec<T> and bold"><code class="inline-verbatim">Vec&lt;T&gt;</code> and <strong>bold</strong></a>`,
  );
});

test("toc: no nested anchors from a linked headline, math-only entry keeps its name", async () => {
  const out = await bake("t.ja.org", "* [[https://example.com][site]] =x=\nbody\n* $S_1$\nbody\n");
  const start = out.indexOf('<nav id="toc"');
  const nav = out.slice(start, out.indexOf("</nav>", start));

  expect(nav).toContain('href="#site x">site <code class="inline-verbatim">x</code></a>');
  expect(nav).not.toContain("example.com");
  expect(nav).toMatch(/href="#S_1" aria-label="S_1"><span class="katex">/u);
});

// --- 3. behavior assertions (components, tiny inputs) ----------------------
test("coderef: line wrapped in .coderef-off, marker -> anchor, prose link styled", async () => {
  const out = await bake("c.ja.org", "#+BEGIN_SRC haskell\nmain = a -- (ref:a)\n#+END_SRC\n\nsee [[(a)]]\n");

  // the whole line IS a single `<a class="coderef-off">` self-link, so the
  // entire full-width highlight is clickable and clicking sets the URL to the
  // coderef and `:target`-highlights it
  expect(out).toContain('<a class="line coderef-off" id="coderef-1-a" href="#coderef-1-a">');
  expect(out).toContain('class="coderef-anchor">a</span>'); // (ref:a) marker -> Shiki-styled anchor
  expect(out).toContain('<a href="#coderef-1-a"><span class="coderef-anchor">a</span></a>'); // prose link
  expect(out).not.toContain("(ref:a)"); // marker consumed
  // JS-free hover: hovering the prose link (a[href="#ID"]) highlights the code
  // line (#ID) via a per-id :has() rule (no runtime JS).
  expect(out).toContain('#content:has(a[href="#coderef-1-a"]:hover) #coderef-1-a{');
});

test("coderef: only coderef-bearing blocks are numbered (a plain block before it doesn't bump N)", async () => {
  const out = await bake(
    "c.ja.org",
    "#+BEGIN_SRC bash\necho hi\n#+END_SRC\n" + // no coderef -> not numbered
      "#+BEGIN_SRC haskell\nx -- (ref:1)\n#+END_SRC\nsee [[(1)]]\n",
  );

  expect(out).toContain('id="coderef-1-1"'); // first coderef block is 1, not 2
  expect(out).not.toContain("coderef-2");
  expect(out).toContain('<a href="#coderef-1-1">'); // prose link resolves to it
});

test("coderef: repeated labels resolve per-block (positional, not last-wins)", async () => {
  // both blocks use label `1`; each prose `[[(1)]]` must target ITS block.
  const out = await bake(
    "c.ja.org",
    "#+BEGIN_SRC haskell\nx -- (ref:1)\n#+END_SRC\nfirst [[(1)]]\n" +
      "#+BEGIN_SRC haskell\ny -- (ref:1)\n#+END_SRC\nsecond [[(1)]]\n",
  );

  expect(out).toContain('id="coderef-1-1"'); // block 1 anchor
  expect(out).toContain('id="coderef-2-1"'); // block 2 anchor

  // first prose link -> block 1, second -> block 2 (the bug pointed both at block 2)
  const links = [...out.matchAll(/<a href="(#coderef-\d+-1)"><span class="coderef-anchor">/gu)].map(([, href]) => href);

  expect(links).toStrictEqual(["#coderef-1-1", "#coderef-2-1"]);
});

test("captions: Figure/Listing/Table numbering, per kind", async () => {
  const out = await bake(
    "cap.ja.org",
    "#+CAPTION: one\n[[./img/a.webp]]\n\n#+CAPTION: two\n[[./img/b.webp]]\n\n" +
      "#+CAPTION: code\n#+BEGIN_SRC bash\nx\n#+END_SRC\n\n#+CAPTION: tbl\n| a |\n|---|\n| 1 |\n",
  );

  expect(out).toContain('<span class="figure-number">Figure 1: </span>');
  expect(out).toContain('<span class="figure-number">Figure 2: </span>');
  expect(out).toContain('<span class="listing-number">Listing 1: </span>');
  expect(out).toContain('<span class="table-number">Table 1: </span>');
});

test("image: #+ATTR_HTML width lands on <img>, not the container", async () => {
  const out = await bake("i.ja.org", "#+ATTR_HTML: :width 880px\n[[./img/a.webp]]\n");

  expect(out).toContain('<img src="/img/a.webp" alt="a.webp" width="880px"');
  expect(out).not.toMatch(/<(p|figure)[^>]*width=/u);
});

test("video: a bare video link renders a <video> with its poster and a download fallback", async () => {
  const out = await bake("v.ja.org", "[[./img/a.mp4]]\n");

  expect(out).toContain(
    '<video src="/img/a.mp4" controls preload="metadata" playsinline poster="/img/a.poster.webp"><a href="/img/a.mp4">a.mp4</a></video>',
  );
  expect(out).not.toContain('content="a.mp4"'); // fallback text isn't the description
});

test("video: #+ATTR_HTML flags land on <video> as booleans, autoplay implies muted", async () => {
  const out = await bake("v.ja.org", "#+ATTR_HTML: :width 600 :autoplay t :loop t :controls nil\n[[./img/a.webm]]\n");

  expect(out).toContain(
    '<video src="/img/a.webm" preload="metadata" playsinline poster="/img/a.poster.webp" width="600" autoplay loop muted>',
  );
  expect(out).not.toMatch(/<p[^>]*(width|autoplay|loop)=/u);
});

test("video: a captioned video is the figure's direct child", async () => {
  const out = await bake("v.ja.org", "#+CAPTION: demo\n[[./img/a.mov]]\n");

  expect(out).toMatch(/<figure><video [^>]*>.*<\/video><figcaption>/u);
});

test("video: a remote video gets no generated poster", async () => {
  const out = await bake("v.ja.org", "[[https://example.com/a.mp4]]\n");

  expect(out).toContain('<video src="https://example.com/a.mp4" controls preload="metadata" playsinline>');
});

test("video: #+ATTR_HTML poster overrides the generated one, and stays off the caption", async () => {
  const out = await bake("v.ja.org", "#+CAPTION: demo\n#+ATTR_HTML: :poster ./img/p.webp\n[[./img/a.mp4]]\n");

  expect(out).toContain('poster="/img/p.webp"><a href=');
  expect(out.match(/poster=/gu)).toHaveLength(1);
});

test("article card: scoped class, org-markup title, thumbnail path", async () => {
  const { meta } = await renderAndBake("a.ja.org", "#+TITLE: =code= t\n#+THUMBNAIL: img/a.webp\nx\n");
  const html = buildIndexHtml([meta], [], []);

  expect(html).toContain(`class="${card.articleCard}"`); // CSS-module scoped class
  expect(html).toContain('<code class="inline-verbatim">code</code> t'); // title htmlized
  expect(html).toContain('src="/img/a.webp"'); // thumbnail not /img/img/
});

// a PNG header: signature + IHDR width/height
function pngHeader(w: number, h: number): Buffer {
  const b = Buffer.alloc(32);
  b.write("\u0089PNG", 0, "latin1");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

test("article card: thumbnail fit from the image ratio, #+THUMBNAIL_FIT overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "thumb-"));
  writeFileSync(join(dir, "wide.png"), pngHeader(1384, 158));
  writeFileSync(join(dir, "og.png"), pngHeader(1200, 630));
  const metaOf = async (org: string): Promise<Meta> => {
    const r = await renderAndBake("a.ja.org", org, { src: dir });
    return r.meta;
  };

  const wide = await metaOf("#+THUMBNAIL: ./wide.png\nx\n");
  const og = await metaOf("#+THUMBNAIL: og.png\nx\n");
  const forced = await metaOf("#+THUMBNAIL: wide.png\n#+THUMBNAIL_FIT: contain\nx\n");
  const html = buildIndexHtml([wide], [], []);

  expect([wide.thumbnailFit, og.thumbnailFit, forced.thumbnailFit]).toStrictEqual(["width", "cover", "contain"]);
  expect(html).toContain(`class="${card.articleCardThumbnail} ${card.thumbnailWidth}"`);
  expect(html).toContain('width="1384" height="158"');
  await expect(metaOf("#+THUMBNAIL_FIT: fill\nx\n")).rejects.toThrow("THUMBNAIL_FIT");
});

test("og:image: a thumbnail the card shows whole links its padded copy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-"));
  writeFileSync(join(dir, "wide.png"), pngHeader(1384, 158));
  writeFileSync(join(dir, "og.png"), pngHeader(1200, 630));
  const wide = await renderAndBake("a.ja.org", "#+THUMBNAIL: wide.png\nx\n", { src: dir });
  const og = await renderAndBake("b.ja.org", "#+THUMBNAIL: og.png\nx\n", { src: dir });

  expect(wide.out).toContain('<meta property="og:image" content="https://toyboot4e.github.io/wide.og.webp">');
  expect(wide.out).toContain('<meta property="og:image:width" content="1200">');
  expect(og.out).toContain('<meta property="og:image" content="https://toyboot4e.github.io/og.png">');
  expect(og.out).toContain('<meta property="og:image:height" content="630">');
});

test("title: <title> strips org markup, <h1> keeps it", async () => {
  const out = await bake("t.ja.org", "#+TITLE: =org= and *bold*\nx\n");

  expect(out).toContain("<title>org and bold - Toybeam</title>"); // stripped
  expect(out).toContain('<h1><code class="inline-verbatim">org</code> and <strong>bold</strong></h1>');
});

test("mathbb: lowercase/digits -> Unicode double-struck, uppercase keeps KaTeX_AMS", async () => {
  const out = await bake("m.ja.org", "$\\mathbb{R}$ $\\mathbb{n}$ $\\mathbb{1}$ and raw \\(\\mathbb{q}\\)\n");

  expect(out).toContain('mord mathbb">R'); // uppercase: native KaTeX_AMS glyph
  expect(out).toContain("\u{1D55F}"); // \mathbb{n} -> 𝕟 (textbb span, LMMathBB font)
  expect(out).toContain("\u{1D7D9}"); // \mathbb{1} -> 𝟙
  expect(out).toContain("\u{1D562}"); // raw-path \mathbb{q} -> 𝕢
  expect(out).not.toContain(String.raw`\mathbb{n}`); // no leftover lowercase \mathbb
});

test("yARUO/AA: verbatim <pre>, org markup NOT parsed", async () => {
  const out = await bake("y.ja.org", "#+BEGIN_YARUO\n( _人_ )  *not bold*\n#+END_YARUO\n");

  expect(out).toContain('<pre tabindex="0" class="yaruo">( _人_ )  *not bold*</pre>');
  expect(out).not.toContain("<sub>"); // _人_ stays literal, not a subscript
});

test("every <pre> is keyboard-focusable so it can be scrolled without a mouse", async () => {
  // simple.css makes every <pre> a scroll container, so each needs a tab stop
  // (WCAG 2.1.1) -- highlighted code, a YARUO block and a plain example alike.
  const code = await bake("c.ja.org", "#+BEGIN_SRC haskell\nmain = pure ()\n#+END_SRC\n");

  expect(code).toContain('<pre tabindex="0" class="hl">');

  const yaruo = await bake("y.ja.org", "#+BEGIN_YARUO\n( _人_ )\n#+END_YARUO\n");

  expect(yaruo).toContain('<pre tabindex="0" class="yaruo">');

  // a src block with no language stays unhighlighted, so its <pre> carries no
  // class at all -- the pass keys off the element, not off a class
  const plain = await bake("p.ja.org", "#+BEGIN_SRC\nplain text\n#+END_SRC\n");

  expect(plain).toContain('<pre tabindex="0">');
});

test(String.raw`math: $$...$$ / \[...\] render as centered display, $...$ stays inline`, async () => {
  const out = await bake("m.ja.org", "$$\na=b\n$$\n\ninline $x$ here\n\n\\[ y=2 \\]\n");

  // uniorg-rehype renders every latex-fragment as math-inline; our handler
  // upgrades $$ and \[ to display so KaTeX emits a centered .katex-display.
  expect([...out.matchAll(/katex-display/gu)]).toHaveLength(2); // $$ and \[ , not $x$
});

test("dETAILS summary: org markup is converted to HTML", async () => {
  const out = await bake("d.ja.org", "#+BEGIN_DETAILS =code= and *bold*\nhidden\n#+END_DETAILS\n");

  expect(out).toContain('<summary><code class="inline-verbatim">code</code> and <strong>bold</strong></summary>');
});

test("diff blocks: changed lines get .diff.add / .diff.remove for +/- backgrounds", async () => {
  const out = await bake("d.ja.org", "#+BEGIN_SRC diff\n- a\n+ b\n#+END_SRC\n");

  expect(out).toContain('<pre tabindex="0" class="hl'); // baked by the tree-sitter highlighter
  expect(out).toMatch(/class="line diff remove"/u); // `- a`
  expect(out).toMatch(/class="line diff add"/u); // `+ b`
});

test("card: [[card:URL]] -> link-card placeholder (URL with :// kept intact)", async () => {
  // `card` is registered in linkTypes (uniorg-parse@3.2.2 anchored type
  // detection), so the `https://` inside no longer hijacks the link type. Test
  // the RENDER placeholder (the bake step would degrade an uncached URL to a
  // plain link) -- the point is the `card:` URL parses to linkType "card" with
  // the full URL intact.
  const { html } = await renderArticle("c.ja.org", "[[card:https://example.com/a?b=1]]\n");

  expect(html).toContain('<a class="link-card" data-link-card="" href="https://example.com/a?b=1">');
});

test("preserve-breaks: soft newline -> <br>, but not against a block boundary", async () => {
  // preserve-breaks (org-export-preserve-breaks): soft newlines in prose/list
  // items become <br>. The newline before a nested block (here the sub-list) is
  // structural and must NOT become a <br>.
  const out = await bake("b.ja.org", "para X\npara Y\n\n- A\n  B\n\n- top\n  - nested\n");

  expect(out).toContain("<p>para X<br>para Y</p>"); // paragraph soft break
  expect(out).toContain("<li>A<br>B</li>"); // list-item continuation
  expect(out).toContain("<li>top<ul><li>nested</li></ul></li>"); // no <br> before nested <ul>
  expect(out).not.toContain("<br><ul>");
});

test("preserve-breaks: code-block newlines stay literal (no <br>)", async () => {
  const out = await bake("b.ja.org", "#+BEGIN_SRC bash\nx\ny\n#+END_SRC\n");

  expect(out).not.toContain("<br>");
});

test("hardbreak: explicit org `\\\\` -> single <br> in paragraphs and list items", async () => {
  // org's explicit line break `\\` at end of line becomes one <br> (NOT doubled
  // against preserve-breaks' own newline handling), in both prose and list items.
  const out = await bake("h.ja.org", "line A \\\\\nline B\n\n- item A \\\\\n  item B\n");

  expect(out).toContain("<p>line A <br>line B</p>"); // paragraph hard break
  expect(out).toContain("<li>item A <br>  item B</li>"); // list-item hard break
  expect(out).not.toContain("<br><br>"); // not doubled
});

test("internal .org link -> .html", async () => {
  const out = await bake("l.ja.org", "see [[./other.org][other]]\n");

  expect(out).toContain('<a href="./other.html">other</a>');
});

test("internal .ja.org / .en.org link -> the page in the current language tree", async () => {
  const out = await bake("l.en.org", "see [[./a.ja.org][a]] and [[./b.en.org][b]]\n");

  expect(out).toContain('<a href="./a.html">a</a>');
  expect(out).toContain('<a href="./b.html">b</a>');
});

test("heading link: [[Heading]] / [[*Heading]] -> #id, matched on rendered text", async () => {
  const out = await bake(
    "l.ja.org",
    "see [[Magit の高速化]], [[*Magit の高速化][this]], [[*Magit の高速化]], [[=foo= bar]] and [[nope]]\n* Magit の高速化\n* =foo= bar\n",
  );

  expect(out).toContain('<a href="#Magit の高速化">Magit の高速化</a>');
  expect(out).toContain('<a href="#Magit の高速化">this</a>');
  expect(out).toContain(
    '<a href="#Magit の高速化">Magit の高速化</a>, <a href="#Magit の高速化">this</a>, <a href="#Magit の高速化">Magit の高速化</a>',
  );
  expect(out).toContain('<a href="#foo bar"><code class="inline-verbatim">foo</code> bar</a>');
  expect(out).not.toContain('href="#nope"');
  expect(out).not.toContain("data-fuzzy");
});

test("#+LINK abbreviation: [[key]] / [[key:tag]] expand, %s takes the tag", async () => {
  const out = await bake(
    "l.ja.org",
    "#+LINK: hk https://hackage.haskell.org/package/\n#+LINK: gh https://github.com/%s/issues\nsee [[hk][Hackage]], [[hk:apecs][apecs]] and [[gh:foo/bar]]\n",
  );

  expect(out).toContain('<a href="https://hackage.haskell.org/package/">Hackage</a>');
  expect(out).toContain('<a href="https://hackage.haskell.org/package/apecs">apecs</a>');
  expect(out).toContain('<a href="https://github.com/foo/bar/issues">https://github.com/foo/bar/issues</a>');
});

test("lang: a source without a language tag is rejected", async () => {
  await expect(renderAndBake("x.org", "x\n")).rejects.toThrow("<name>.ja.org");
});

// --- 4. languages ------------------------------------------------------------
test("lang: untranslated Japanese article gets a root stand-in with English chrome", async () => {
  const r = await renderAndBake("x.ja.org", "#+TITLE: Hi\n#+FILETAGS: :misc:\n[[./img/a.webp]]\n* Sec\nbody\n");

  expect(r.rel).toBe("ja/x.html");
  expect(r.out).toContain('<html lang="ja">');
  expect(r.out).toContain('<a href="/x.html" hreflang="en" lang="en"'); // switch -> stand-in
  expect(r.out).not.toContain('rel="alternate"'); // the stand-in is no translation
  expect(r.out).not.toContain('rel="canonical"');
  expect(r.out).toContain('src="/img/a.webp"'); // pinned: /ja/ is a directory deeper
  expect(r.out).toContain('href="/ja/tags/misc.html"');
  expect(r.pages.map((p) => p.rel)).toStrictEqual(["ja/x.html", "x.html", "en/x.html"]);
  expect(r.fallback).toMatchObject({ rel: "x.html" });

  const fb = String(r.fallback?.out);

  expect(fb).toContain('<html lang="ja">'); // the body is still Japanese
  expect(fb).toContain('<header role="banner" lang="en">');
  expect(fb).toContain('<footer role="contentinfo" lang="en">');
  expect(fb).toContain('<p class="notice" role="note" lang="en">');
  expect(fb).toContain('<link rel="canonical" href="https://toyboot4e.github.io/ja/x.html"/>');
  expect(fb).toContain('<a href="/ja/x.html" hreflang="ja" lang="ja"'); // switch back
  expect(fb).toContain('aria-label="Contents" lang="en"'); // ToC built from the baked body
  expect(fb).toContain('href="#Sec"');
  expect(fb).toContain('src="/img/a.webp"');
  expect(fb).toContain('href="/ja/tags/misc.html"'); // Japanese tag pages surely list it
});

test("lang: translated pair links both ways; English at the root and /en/", async () => {
  const ja = await renderAndBake("diary/x.ja.org", "#+TITLE: Hi\nbody\n", { counterpart: true });

  expect(ja.fallback).toBeNull();
  expect(ja.pages.map((p) => p.rel)).toStrictEqual(["ja/diary/x.html"]);
  expect(ja.out).toContain('<link rel="alternate" hreflang="en" href="https://toyboot4e.github.io/diary/x.html">');
  expect(ja.out).toContain('<link rel="alternate" hreflang="ja" href="https://toyboot4e.github.io/ja/diary/x.html">');
  expect(ja.out).toContain(
    '<link rel="alternate" hreflang="x-default" href="https://toyboot4e.github.io/diary/x.html">',
  );

  const en = await renderAndBake(
    "diary/x.en.org",
    "#+TITLE: Hi\n#+FILETAGS: :misc:\n[[../img/a.webp]] [[./y.org][y]]\n",
    {
      counterpart: true,
    },
  );

  expect(en.rel).toBe("diary/x.html");
  expect(en.pages.map((p) => p.rel)).toStrictEqual(["diary/x.html", "en/diary/x.html"]);
  expect(en.lang).toBe("en");
  expect(en.isDiary).toBe(true);
  expect(en.out).toContain('<html lang="en">');
  expect(en.out).toContain('<header role="banner">'); // chrome matches the page: no lang mark
  expect(en.out).toContain('<link rel="canonical" href="https://toyboot4e.github.io/diary/x.html">'); // for the /en/ copy
  expect(en.out).toContain('<a href="/ja/diary/x.html" hreflang="ja" lang="ja"');
  expect(en.out).toContain('<meta property="og:locale" content="en_US">');
  expect(en.out).toContain('src="/img/a.webp"');
  expect(en.out).toContain('href="./y.html"'); // article links stay in the language tree
  expect(en.out).toContain('href="/tags/misc.html"');
});

test("lang: English-only article has no language switch", async () => {
  const en = await renderAndBake("x.en.org", "#+TITLE: Hi\nbody\n");

  expect(en.out).not.toContain('hreflang="ja" lang="ja"');
});

test("lang: only the English root index redirects Japanese browsers to /ja/", () => {
  const en = buildIndexHtml([], [], [], { ui: "en" });

  expect(en).toContain("location.replace('/ja/')");
  expect(en).toContain('<html lang="en" class="home">');
  expect(en).toContain('<link rel="canonical" href="https://toyboot4e.github.io/"/>');
  expect(en).toContain('<span aria-current="page">EN</span> / <a href="/ja/index.html" hreflang="ja" lang="ja"');
  expect(en).not.toContain('id="Diary"'); // no English diary yet

  const ja = buildIndexHtml([], [], []);

  expect(ja).not.toContain("location.replace");
  expect(ja).toContain('<a href="/index.html" hreflang="en" lang="en"');
});

test("mermaid: an unrendered diagram keeps its source and counts as unknown (fails strict)", async () => {
  resetStats();
  const out = await bake("m.ja.org", "#+BEGIN_SRC mermaid\nflowchart LR\n  never --> rendered\n#+END_SRC\n");

  expect(out).toContain("never --&gt; rendered");
  expect(out).not.toContain('<div class="mermaid">');
  expect(getStats().nUnknown).toBe(1);
});

test("mermaid: findDiagram needs both themes, sizes from the viewBox, prefers accTitle as alt", () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaid-"));
  const source = "flowchart LR\n  accTitle: A to B\n  a --> b\n";
  const light = mermaidFile(source, "light");
  const dark = mermaidFile(source, "dark");
  writeFileSync(join(dir, light), '<svg viewBox="4 4 99.5 20"></svg>');

  expect(findDiagram(source, dir)).toBeNull();

  writeFileSync(join(dir, dark), "<svg></svg>");

  expect(findDiagram(source, dir)).toStrictEqual({ files: { light, dark }, width: 100, height: 20, alt: "A to B" });
});
