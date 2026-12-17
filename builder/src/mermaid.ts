// Locating the pre-rendered SVGs of `#+BEGIN_SRC mermaid` blocks. Mermaid needs a
// browser to lay a diagram out, so `just mermaid` (render-mermaid.ts) renders them
// before the build into gitignored files named after the block's source, and bake.ts
// only references them.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Repo-root-relative (builder/{src,dist}/ -> ../..), so it resolves regardless of cwd.
export const MERMAID_DIR = join(import.meta.dirname, "..", "..", "src", "img", "mermaid");

export const mermaidFile = (source: string): string =>
  `${createHash("sha256").update(source.trimEnd()).digest("hex").slice(0, 16)}.svg`;

export type Diagram = { file: string; width: number; height: number; alt: string };

// Mermaid's own accessibility statements, else the source, which holds every label.
const altOf = (source: string): string =>
  (/^\s*accDescr\s*:(.+)$/mu.exec(source)?.[1] ?? /^\s*accTitle\s*:(.+)$/mu.exec(source)?.[1] ?? source).trim();

// null when not rendered yet.
export function findDiagram(source: string, dir = MERMAID_DIR): Diagram | null {
  const file = mermaidFile(source);
  let svg: string;
  try {
    svg = readFileSync(join(dir, file), "utf8");
  } catch {
    return null;
  }
  const [, width, height] = /\sviewBox="\S+ \S+ (\S+) (\S+)"/u.exec(svg) ?? [];
  if (width === undefined || height === undefined) {
    throw new Error(`mermaid: no viewBox in ${file}`);
  }
  return { file, width: Math.ceil(Number(width)), height: Math.ceil(Number(height)), alt: altOf(source) };
}
