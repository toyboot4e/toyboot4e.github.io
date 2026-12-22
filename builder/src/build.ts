// The build: `.org` sources -> static site, with uniorg (a JS org-mode parser).
// Bundled by `vite build` (run as `bun dist/main.js`), so `render.tsx` can import
// its `.module.css` files directly (Vite resolves the scoped class maps).
//
// Each article is rendered AND baked (tree-sitter + KaTeX + link cards) in one
// pass -- no intermediate write-then-re-parse. Render lives in `render.tsx`, the
// bake engine in `bake.ts`. Rendering is single-threaded (the per-file work shares
// one warm tree-sitter/uniorg setup), overlapped with the static + KaTeX copies.
//
// Paths are resolved relative to the repo root (this file's ../..), so the build
// is cwd-independent. Writes to `out/` by default (set OUT_DIR to override).
import { readdir, mkdir, writeFile, rm, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { cpus } from "node:os";
import {
  buildIndexHtml,
  buildTagHtml,
  isMeta,
  OG_IMAGE_SIZE,
  paddedOgImageOf,
  posterOf,
  VIDEO_RE,
  type Meta,
} from "./render.tsx";
// Light helpers only -- the orchestrator must NOT import bake.ts (its tree-sitter
// grammar-loading setup is heavy); the render shards own the bake.
import { copyKatexAssets, isBakeStats, mergeStats, stamp, type BakeStats } from "./bake-util.ts";
import { arrayOf, isBoolean, isString, objectOf, parseJson } from "./guard.ts";
import { buildAssets } from "./assets.ts";
import { destsOf, hasLang, isLang, type Lang } from "./lang.ts";

// builder/src/build.ts -> repo root; HERE is builder/src
const HERE = import.meta.dirname;
const ROOT = join(HERE, "..", "..");
export const SRC = join(ROOT, "src");
export const OUT = process.env.OUT_DIR ?? join(ROOT, "out");
export const STRICT = process.argv.includes("--strict") || Boolean(process.env.CI);
// Render is sharded across this many parallel `bun dist/render-shard.js` child processes (one
// warm tree-sitter/uniorg setup each). Past ~6 the per-process startup
// outweighs the shrinking per-shard work; override with BUILD_WORKERS.
const WORKERS = Math.max(1, Number(process.env.BUILD_WORKERS) || Math.min(cpus().length, 6));

// Render shards MUST run the Vite-built bundle (dist/render-shard.js): Vite
// resolves the `*.module.css` imports to their scoped class maps at build time.
// Running the .ts source directly (e.g. `bun src/render-shard.ts`) bypasses Vite,
// so those imports are undefined and every CSS-module class (ToC, cards, keyboard)
// silently vanishes. `HERE` is dist/ under `bun dist/main.js` but src/ under the
// vite-node watch daemon, so derive the shard path from ROOT, not HERE.
const BUILDER = join(ROOT, "builder");
const SHARD = join(BUILDER, "dist", "render-shard.js");

export type ShardResult = { rel: string; lang: Lang; isDiary: boolean; meta: Meta };
export type WorkerOut = { results: ShardResult[]; stats: BakeStats };
const isWorkerOut = objectOf<WorkerOut>({
  results: arrayOf(objectOf<ShardResult>({ rel: isString, lang: isLang, isDiary: isBoolean, meta: isMeta })),
  stats: isBakeStats,
});

// List .org sources relative to SRC, skipping generated tag pages and index.org.
// `src/tags/` holds generated tag pages (we regenerate our own below), so skip
// the whole `tags/` subtree here.
export async function listOrg(dir: string, base = dir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const lists = await Promise.all(
    entries.map(async (e): Promise<string[]> => {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        return e.name === "tags" ? [] : listOrg(p, base);
      }
      // relative to SRC
      return e.name.endsWith(".org") && e.name !== "index.org" ? [p.slice(base.length + 1)] : [];
    }),
  );
  return lists.flat();
}

// Static files copied verbatim: these extensions, recursive, excluding `ltximg/`
// (local LaTeX previews). Catches loose files like `og-preview.html` plus the
// `style/` and `img/` trees, while skipping `.org` sources and `.drawio`/`.ts`
// diagram/source files.
export const STATIC_RE = /\.(html|js|css|png|jpe?g|webp|gif|svg|mp4|webm|m4v|mov|woff2|pdf|webmanifest)$/iu;

export async function listStatic(dir: string, base = dir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const lists = await Promise.all(
    entries.map(async (e): Promise<string[]> => {
      // local LaTeX previews (not shipped)
      if (e.name === "ltximg") {
        return [];
      }
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        return listStatic(p, base);
      }
      return STATIC_RE.test(e.name) ? [p.slice(base.length + 1)] : [];
    }),
  );
  return lists.flat();
}

async function ffmpeg(args: string[], what: string): Promise<Buffer> {
  const child = spawn("ffmpeg", ["-v", "error", "-y", ...args], { stdio: ["ignore", "pipe", "pipe"] });
  const out: Buffer[] = [];
  let err = "";
  child.stdout.on("data", (d: Buffer) => {
    out.push(d);
  });
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString();
  });
  return new Promise<Buffer>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(out));
      } else {
        reject(new Error(`ffmpeg: no ${what}: ${err.trim()}`));
      }
    });
  });
}

// A video's last frame as its poster (`posterOf`). iOS WebKit paints no frame
// of a video before playback, and style.ts resets an ended video, which then
// shows the poster: the last frame keeps that reset invisible.
export async function makePoster(rel: string): Promise<void> {
  const dest = join(OUT, posterOf(rel));
  await mkdir(dirname(dest), { recursive: true });
  // `reverse` over the last second: only the final frame is encoded.
  // oxfmt-ignore
  await ffmpeg([
    "-sseof", "-1", "-i", join(SRC, rel), "-vf", "reverse", "-frames:v", "1",
    "-f", "image2", "-c:v", "libwebp", "-quality", "80", "-compression_level", "6", dest,
  ], `poster for ${rel}`);
}

// The padded og:image of a thumbnail the card shows whole (`paddedOgImageOf`):
// fitted into the OG box edge to edge, as the card shows it, on the mean colour
// of its top and bottom rows so the padding continues the screenshot's
// background (a corner pixel can be a stray border). Lossless: lossy webp's
// colour shift draws a visible seam between padding and image.
export async function makeOgImage(meta: Pick<Meta, "thumbnail" | "thumbnailFit">): Promise<void> {
  const og = paddedOgImageOf(meta);
  if (og === null || meta.thumbnail === null) {
    return;
  }
  const src = join(SRC, meta.thumbnail);
  const dest = join(OUT, og);
  await mkdir(dirname(dest), { recursive: true });
  // oxfmt-ignore
  const px = await ffmpeg([
    "-i", src, "-vf", "split[a][b];[a]crop=iw:1:0:0[t];[b]crop=iw:1:0:ih-1[u];[t][u]vstack,scale=1:1:flags=area",
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], `edge colour of ${meta.thumbnail}`);
  const color = `0x${px.subarray(0, 3).toString("hex").padStart(6, "f")}`;
  const { width: w, height: h } = OG_IMAGE_SIZE;
  const box = `w=${w}:h=${h}:force_original_aspect_ratio=decrease`;
  // oxfmt-ignore
  await ffmpeg([
    "-i", src, "-vf", `scale=${box}:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${color}`,
    "-frames:v", "1", "-f", "image2", "-c:v", "libwebp", "-lossless", "1", "-compression_level", "6", dest,
  ], `og:image for ${meta.thumbnail}`);
}

// One per distinct thumbnail: a ja/en pair shares it.
export async function makeOgImages(metas: Iterable<Pick<Meta, "thumbnail" | "thumbnailFit">>): Promise<void> {
  const byOg = new Map<string, Pick<Meta, "thumbnail" | "thumbnailFit">>();
  for (const m of metas) {
    const og = paddedOgImageOf(m);
    if (og !== null) {
      byOg.set(og, m);
    }
  }
  await Promise.all(Array.from(byOg.values(), async (m) => makeOgImage(m)));
}

// Copy static files into OUT, plus a generated poster per video. Rendered pages
// win on the (currently nonexistent) name collision -- this runs concurrently
// with the render, so skip any dest the render already wrote.
export async function copyStatic(): Promise<number> {
  const rels = await listStatic(SRC);
  await Promise.all([
    ...rels.map(async (rel) => {
      const dest = join(OUT, rel);
      await mkdir(dirname(dest), { recursive: true });
      // force:false + errorOnExist:false already skips an existing dest
      await cp(join(SRC, rel), dest, { force: false, errorOnExist: false });
    }),
    ...rels.filter((rel) => VIDEO_RE.test(rel)).map(async (rel) => makePoster(rel)),
  ]);
  return rels.length;
}

const PROF = Boolean(process.env.BUILD_PROF);

// sort newest-first by href (dates lead the filenames)
export const byHrefDesc = (a: Meta, b: Meta): number => (a.href < b.href ? 1 : -1);

// Render+bake one shard in a child `bun` process running the bundled
// dist/render-shard.js (plain JS -- no per-process Vite boot), which writes the
// pages and prints its metadata + stats as JSON on stdout. Sharding across child
// processes is how we parallelise. The shard MUST be the Vite-built bundle (see
// SHARD) -- the raw .ts has unresolved CSS-module imports.
async function runShard(files: string[]): Promise<WorkerOut> {
  return new Promise((resolve, reject) => {
    if (!existsSync(SHARD)) {
      reject(
        new Error(
          `render shard bundle missing: ${SHARD}\n  run \`bunx vite build -c vite.build.config.ts\` (in builder/) first`,
        ),
      );
      return;
    }
    const child = spawn("bun", [SHARD, ...files], {
      cwd: BUILDER, // builder/, for node_modules resolution
      env: { ...process.env, OUT_DIR: OUT },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      buf += d;
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve(parseJson(buf, isWorkerOut, "render shard output"));
      } else {
        reject(new Error(`render shard failed (exit ${String(code)})`));
      }
    });
  });
}

// Write one finished page: stamp (postprocess idempotency) + write. Used for the
// index + tag pages, which carry no code/math/cards and skip the bake entirely.
export async function writePage(rel: string, html: string): Promise<void> {
  const dest = join(OUT, rel);
  await mkdir(join(dest, ".."), { recursive: true });
  await writeFile(dest, stamp(html));
}

// One language's listings: newest first; tags come from devlog entries only.
export type Listing = { metas: Meta[]; diaryMetas: Meta[]; allTags: string[] };
export type Listings = Record<Lang, Listing>;

const emptyListing = (): Listing => ({ metas: [], diaryMetas: [], allTags: [] });

export function listings(entries: Iterable<{ lang: Lang; isDiary: boolean; meta: Meta }>): Listings {
  const ls: Listings = { ja: emptyListing(), en: emptyListing() };
  for (const e of entries) {
    (e.isDiary ? ls[e.lang].diaryMetas : ls[e.lang].metas).push(e.meta);
  }
  for (const l of Object.values(ls)) {
    l.metas.sort(byHrefDesc);
    l.diaryMetas.sort(byHrefDesc);
    l.allTags = [...new Set(l.metas.flatMap((m) => m.tags))].toSorted();
  }
  return ls;
}

// (Re)generate both indexes + every tag page from the article metadata. The watch
// daemon calls this whenever an article's metadata (title/date/tags) changes.
export async function writeIndexAndTags(ls: Listings): Promise<void> {
  const prefix = { ja: "ja/", en: "" } as const;
  const writes: Promise<void>[] = [];
  const write = (ui: Lang, rel: string, html: string): void => {
    for (const dest of destsOf(ui, `${prefix[ui]}${rel}`)) {
      writes.push(writePage(dest, html));
    }
  };
  for (const ui of ["ja", "en"] as const) {
    const { metas, diaryMetas, allTags } = ls[ui];
    const otherTags = new Set(ls[ui === "ja" ? "en" : "ja"].allTags);
    write(ui, "index.html", buildIndexHtml(metas, diaryMetas, allTags, { ui }));
    for (const tag of allTags) {
      write(
        ui,
        `tags/${tag}.html`,
        buildTagHtml(
          tag,
          metas.filter((m) => m.tags.includes(tag)),
          allTags,
          { ui, altTag: otherTags.has(tag) },
        ),
      );
    }
  }
  await Promise.all(writes);
}

export type FullBuild = {
  outs: WorkerOut[];
  listings: Listings;
  stats: BakeStats;
  nStatic: number;
};

// The whole site build: clean OUT, render+bake every article (concurrently with
// the static + KaTeX copies), then assemble the index + tag pages.
export async function fullBuild(): Promise<FullBuild> {
  const t0 = performance.now();
  const lap = (l: string): void => {
    if (PROF) {
      console.error(`  [phase] ${l}: ${Math.round(performance.now() - t0)}ms`);
    }
  };
  // Wipe OUT's contents (drop stale output) but keep the dir and its tracked
  // `.gitkeep`, so building the default `out/` doesn't churn git every run.
  await mkdir(OUT, { recursive: true });
  const stale = await readdir(OUT);
  await Promise.all(
    stale.filter((e) => e !== ".gitkeep").map(async (e) => rm(join(OUT, e), { recursive: true, force: true })),
  );
  lap("clean OUT");

  const files = await listOrg(SRC);
  const bare = files.filter((f) => !hasLang(f));
  if (bare.length > 0) {
    throw new Error(`name the language, as <name>.ja.org or <name>.en.org: ${bare.join(", ")}`);
  }
  lap("listOrg");

  // Round-robin the sources across shards (interleaves big/small, code-heavy/
  // prose), then render each shard in a parallel child process. The static +
  // KaTeX copies run alongside so their I/O overlaps the CPU-bound rendering.
  const nShards = Math.min(WORKERS, files.length) || 1;
  const shards: string[][] = Array.from({ length: nShards }, (_, s) => files.filter((_f, i) => i % nShards === s));
  // buildAssets() runs concurrently with the render (the shards don't need its
  // output); copyStatic waits for it, since it ships the freshly built *.min.*.
  const [outs, nStatic] = await Promise.all([
    Promise.all(shards.map(async (s) => runShard(s))),
    buildAssets().then(async () => copyStatic()),
    copyKatexAssets(OUT),
  ]);
  lap("render+assets+static+katex");

  const results = outs.flatMap((o) => o.results);
  const ls = listings(results);
  await Promise.all([writeIndexAndTags(ls), makeOgImages(results.map((r) => r.meta))]);
  lap("index+tags+og");

  return { outs, listings: ls, stats: mergeStats(outs.map((o) => o.stats)), nStatic };
}
