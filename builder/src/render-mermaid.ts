// Render `#+BEGIN_SRC mermaid` blocks to `src/img/mermaid/*.svg` with `mmdc`
// (mermaid-cli); the build (`builder/src/bake.ts`) only ever *references* them.
// Run via bun (`just mermaid`). Usage:
//
//   just mermaid            # render new diagrams, drop unreferenced ones
//   just mermaid --force    # re-render everything (new mmdc, changed CONFIG)

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unified } from "unified";
import type { OrgNode } from "uniorg";
import parse from "uniorg-parse";
import { errorText } from "./guard.ts";
import { MERMAID_DIR, mermaidFile } from "./mermaid.ts";

const SRC_DIR = join(import.meta.dirname, "..", "..", "src");

// SVG <text> labels: HTML ones sit in boxes sized for this machine's fonts and
// get clipped wherever the reader's are wider.
const CONFIG = { htmlLabels: false, flowchart: { htmlLabels: false }, fontFamily: "sans-serif" };

const force = process.argv.slice(2).some((a) => a === "--force" || a === "-f");

// mmdc only looks for puppeteer's own download; fall back to an installed Chrome.
const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const env = { ...process.env };
if (env["PUPPETEER_EXECUTABLE_PATH"] === undefined && existsSync(MAC_CHROME)) {
  env["PUPPETEER_EXECUTABLE_PATH"] = MAC_CHROME;
}

// Puppeteer launch options; the nix build passes `--no-sandbox` this way.
const puppeteerConfig = env["MERMAID_PUPPETEER_CONFIG"];

function mermaidSources(node: OrgNode): string[] {
  if (node.type === "src-block") {
    return node.language === "mermaid" ? [node.value] : [];
  }
  return "children" in node ? node.children.flatMap((c) => mermaidSources(c)) : [];
}

async function collect(): Promise<Set<string>> {
  const rels = await readdir(SRC_DIR, { recursive: true });
  const texts = await Promise.all(
    rels.filter((rel) => rel.endsWith(".org")).map(async (rel) => readFile(join(SRC_DIR, rel), "utf8")),
  );
  const parser = unified().use(parse);
  return new Set(
    texts.filter((t) => /^\s*#\+begin_src\s+mermaid/imu.test(t)).flatMap((t) => mermaidSources(parser.parse(t))),
  );
}

async function mmdc(source: string, config: string): Promise<void> {
  const args = ["-q", "-i", "-", "-o", join(MERMAID_DIR, mermaidFile(source)), "-t", "default"];
  if (puppeteerConfig !== undefined) {
    args.push("-p", puppeteerConfig);
  }
  const child = spawn("mmdc", [...args, "-c", config, "-b", "transparent", "--no-font-embed"], {
    env,
    stdio: ["pipe", "ignore", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString();
  });
  // a missing mmdc is reported by the child's `error` event
  child.stdin.on("error", () => {
    /* EPIPE */
  });
  child.stdin.end(source);
  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(err.trim() || `mmdc exited with ${String(code)}`));
      }
    });
  });
}

const sources = [...(await collect())];
await mkdir(MERMAID_DIR, { recursive: true });
const existing = new Set(await readdir(MERMAID_DIR));
const jobs = sources.filter((source) => force || !existing.has(mermaidFile(source)));

let nFailed = 0;
if (jobs.length > 0) {
  const tmp = await mkdtemp(join(tmpdir(), "mermaid-"));
  const config = join(tmp, "config.json");
  await writeFile(config, JSON.stringify(CONFIG));
  for (const source of jobs) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each run boots a whole browser
      await mmdc(source, config);
    } catch (error) {
      nFailed++;
      console.warn(`  ! mermaid: ${errorText(error)}\n${source}`);
    }
  }
  await rm(tmp, { recursive: true });
}

const referenced = new Set(sources.map((source) => mermaidFile(source)));
const stale = [...existing].filter((f) => /^[0-9a-f]{16}(?:\.(?:light|dark))?\.svg$/u.test(f) && !referenced.has(f));
await Promise.all(stale.map(async (f) => rm(join(MERMAID_DIR, f))));

console.log(
  `mermaid: ${jobs.length - nFailed} rendered, ${referenced.size - jobs.length} kept, ` +
    `${nFailed} failed, ${stale.length} pruned`,
);
if (nFailed > 0) {
  process.exit(1);
}
