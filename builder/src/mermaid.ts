// Locating the pre-rendered SVGs of `#+BEGIN_SRC mermaid` blocks. Mermaid needs a
// browser to lay a diagram out, so `just mermaid` (render-mermaid.ts) renders them
// before the build into gitignored files named after the block's source, and bake.ts
// only references them.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MERMAID_THEMES = ["light", "dark"] as const;
export type MermaidTheme = (typeof MERMAID_THEMES)[number];

// Repo-root-relative (builder/{src,dist}/ -> ../..), so it resolves regardless of cwd.
export const MERMAID_DIR = join(import.meta.dirname, "..", "..", "src", "img", "mermaid");

export const mermaidFile = (source: string, theme: MermaidTheme): string =>
  `${createHash("sha256").update(source.trimEnd()).digest("hex").slice(0, 16)}.${theme}.svg`;

export type Diagram = { files: Record<MermaidTheme, string>; width: number; height: number; alt: string };

// Mermaid's own accessibility statements, else the source, which holds every label.
const altOf = (source: string): string =>
  (/^\s*accDescr\s*:(.+)$/mu.exec(source)?.[1] ?? /^\s*accTitle\s*:(.+)$/mu.exec(source)?.[1] ?? source).trim();

// null when either theme has not been rendered yet.
export function findDiagram(source: string, dir = MERMAID_DIR): Diagram | null {
  const files = { light: mermaidFile(source, "light"), dark: mermaidFile(source, "dark") };
  let svg: string;
  try {
    svg = readFileSync(join(dir, files.light), "utf8");
    readFileSync(join(dir, files.dark));
  } catch {
    return null;
  }
  const [, width, height] = /\sviewBox="\S+ \S+ (\S+) (\S+)"/u.exec(svg) ?? [];
  if (width === undefined || height === undefined) {
    throw new Error(`mermaid: no viewBox in ${files.light}`);
  }
  return { files, width: Math.ceil(Number(width)), height: Math.ceil(Number(height)), alt: altOf(source) };
}
