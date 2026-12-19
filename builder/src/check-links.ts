// Report dead external links in the org sources. Run via bun (`just linkcheck`).
// Network-bound and flaky by nature, so it is never part of the build or CI.
//
//   just linkcheck                    # every src/**/*.org
//   just linkcheck src/foo.ja.org     # only the given files
//   just linkcheck -v                 # also list the links hosts refused to answer
//   just linkcheck -f                 # ignore the cache, re-check everything
//
// Verdicts are cached in the gitignored `.linkcheck-cache.json`: working and
// refused links for 7-21 days (spread by a hash of the URL, so a routine run
// re-checks a small slice instead of everything expiring at once), dead and
// failing ones for a day (fixing a link
// changes its URL, so only a site coming back needs the re-check). A re-run
// fetches only new and stale URLs. A rate-limited host (AtCoder answers 429 after a
// few dozen requests) is not waited out: its links are reported as refused and
// retried on a later run.
//
// Links come from uniorg's own parse (plain, angle, bracket and `card:` links), so
// URLs in src/example/export blocks and =verbatim= are skipped exactly as the
// render skips them. Exits 1 when a link is dead.

import { parse } from "uniorg-parse/lib/parser.js";
import { defaultOptions } from "uniorg-parse/lib/parse-options.js";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve as resolvePath } from "node:path";
import { errorText, isNumber, isString, literal, objectOf, parseJson, recordOf } from "./guard.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const SRC_DIR = join(ROOT, "src");
const CACHE_FILE = join(ROOT, ".linkcheck-cache.json");
const DAY_MS = 86_400_000;
const MIN_AGE_DAYS = 7;
const UA = "Mozilla/5.0 (compatible; toyboot4e-devlog-linkcheck/1.0; +https://toyboot4e.github.io/)";
// Bun's fetch peaks near 64 requests in flight (more just turns into local
// timeouts), and GitHub answers 429 to bursts much over 8.
const TIMEOUT_MS = 8000;
const GLOBAL_LIMIT = 64;
const HOST_LIMIT = 8;
const MAX_RETRY_WAIT_MS = 3000;
const SKIP_HOST = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|(www\.)?example\.(com|org|net))/u;

type Kind = "dead" | "error" | "blocked" | "ok";
type Verdict = { kind: Kind; detail: string };
type Site = { file: string; line: number };

const args = process.argv.slice(2);
const verbose = args.includes("-v") || args.includes("--verbose");
const force = args.includes("-f") || args.includes("--force");
const fileArgs = args.filter((a) => !a.startsWith("-")).map((a) => resolvePath(ROOT, a));

const sleep = async (ms: number): Promise<void> => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, Math.max(ms, 0));
  });
};

async function orgFiles(): Promise<string[]> {
  if (fileArgs.length > 0) {
    return fileArgs;
  }
  const entries = await readdir(SRC_DIR, { recursive: true });
  return entries
    .filter((e) => e.endsWith(".org"))
    .map((e) => join(SRC_DIR, e))
    .toSorted();
}

type OrgNode = { type: string; linkType?: string; rawLink?: string; path?: string; children?: OrgNode[] };

function linksOf(text: string): { raw: string; url: string }[] {
  const tree = parse(text, { ...defaultOptions, linkTypes: [...defaultOptions.linkTypes, "card"] }) as OrgNode;
  const out: { raw: string; url: string }[] = [];
  const walk = (n: OrgNode): void => {
    if (n.type === "link" && n.rawLink !== undefined) {
      const url = n.linkType === "card" ? (n.path ?? "") : n.rawLink;
      if (/^https?:\/\//u.test(url)) {
        out.push({ raw: n.rawLink, url });
      }
    }
    for (const c of n.children ?? []) {
      walk(c);
    }
  };
  walk(tree);
  return out;
}

async function collect(): Promise<Map<string, Site[]>> {
  const sites = new Map<string, Site[]>();
  const files = await orgFiles();
  const texts = await Promise.all(files.map(async (f) => readFile(f, "utf8")));
  for (const [i, file] of files.entries()) {
    const text = texts[i] ?? "";
    let from = 0;
    for (const { raw, url } of linksOf(text)) {
      let at = text.indexOf(raw, from);
      if (at < 0) {
        at = text.indexOf(raw);
      }
      if (at >= 0) {
        from = at + raw.length;
      }
      const line = at < 0 ? 0 : text.slice(0, at).split("\n").length;
      const key = url.replace(/#.*$/u, "");
      let host = "";
      try {
        ({ host } = new URL(key));
      } catch {
        // an unparsable URL is reported as dead by `check`
      }
      if (SKIP_HOST.test(host)) {
        continue;
      }
      const list = sites.get(key) ?? [];
      list.push({ file: relative(ROOT, file), line });
      sites.set(key, list);
    }
  }
  return sites;
}

class Gate {
  private readonly waiters: (() => void)[] = [];
  private free: number;
  public constructor(free: number) {
    this.free = free;
  }
  public async run<T>(f: () => Promise<T>): Promise<T> {
    if (this.free > 0) {
      this.free -= 1;
    } else {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    try {
      return await f();
    } finally {
      this.release();
    }
  }
  private release(): void {
    const waiter = this.waiters.shift();
    if (waiter === undefined) {
      this.free += 1;
    } else {
      waiter();
    }
  }
}

// A 429 pauses the host's later requests for Retry-After (capped); once a host
// has rate-limited twice the rest of its links are reported as refused unfetched.
type Host = { pausedUntil: number; limited: number };

function retryAfterMs(res: Response): number {
  const v = res.headers.get("retry-after") ?? "";
  const secs = Number(v);
  const at = Date.parse(v);
  let ms = 1000;
  if (v !== "" && Number.isFinite(secs)) {
    ms = secs * 1000;
  } else if (!Number.isNaN(at)) {
    ms = at - Date.now();
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_WAIT_MS);
}

function classify(status: number): Kind {
  if (status < 400) {
    return "ok";
  }
  if (status === 401 || status === 403 || status === 429 || status === 999) {
    return "blocked";
  }
  if (status >= 500) {
    return "error";
  }
  return "dead";
}

async function fetchOnce(url: string, gate: Gate): Promise<Verdict | Response> {
  return gate.run(async (): Promise<Verdict | Response> => {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: { "user-agent": UA, accept: "text/html,*/*;q=0.8" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel();
      return res;
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        return { kind: "error", detail: "timeout" };
      }
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      const gone = code === "ENOTFOUND" || code === "ECONNREFUSED" || /certificate/iu.test(errorText(error));
      return { kind: gone ? "dead" : "error", detail: code || errorText(error) };
    }
  });
}

async function check(url: string, host: Host, gate: Gate): Promise<Verdict> {
  let last: Verdict = { kind: "error", detail: "no attempt" };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (host.limited >= 2) {
      return { kind: "blocked", detail: "429" };
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- one retry, sequential by design
    await sleep(host.pausedUntil - Date.now());
    // oxlint-disable-next-line eslint/no-await-in-loop -- one retry, sequential by design
    const res = await fetchOnce(url, gate);
    if (!(res instanceof Response)) {
      return res;
    }
    last = { kind: classify(res.status), detail: String(res.status) };
    if (res.status === 429) {
      host.limited += 1;
      host.pausedUntil = Math.max(host.pausedUntil, Date.now() + retryAfterMs(res));
      continue;
    }
    if (last.kind !== "error") {
      return last;
    }
  }
  return last;
}

const hash = (text: string): number => {
  let h = 0;
  for (const ch of text) {
    h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 1_000_003;
  }
  return h;
};

type Cached = { kind: Kind; detail: string; at: number };
const isCached = objectOf({
  kind: literal("dead", "error", "blocked", "ok"),
  detail: isString,
  at: isNumber,
});

async function loadCache(): Promise<Record<string, Cached>> {
  if (force) {
    return {};
  }
  try {
    return parseJson(await readFile(CACHE_FILE, "utf8"), recordOf(isCached), CACHE_FILE);
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const started = Date.now();
  const sites = await collect();
  const byHost = new Map<string, string[]>();
  for (const url of sites.keys()) {
    let host = "";
    try {
      ({ host } = new URL(url));
    } catch {
      // grouped under "" and failed by fetch
    }
    byHost.set(host, [...(byHost.get(host) ?? []), url]);
  }

  const cache = await loadCache();
  const now = Date.now();
  const verdicts = new Map<string, Verdict>();
  for (const url of sites.keys()) {
    const c = cache[url];
    const ttl =
      c?.kind === "ok" || c?.kind === "blocked" ? (MIN_AGE_DAYS + (hash(url) % (2 * MIN_AGE_DAYS))) * DAY_MS : DAY_MS;
    if (c && now - c.at < ttl) {
      verdicts.set(url, c);
    }
  }
  const reused = verdicts.size;
  for (const [host, urls] of byHost) {
    const todo = urls.filter((u) => !verdicts.has(u));
    if (todo.length > 0) {
      byHost.set(host, todo);
    } else {
      byHost.delete(host);
    }
  }

  const gate = new Gate(GLOBAL_LIMIT);
  const tty = process.stderr.isTTY;
  const progress = (): void => {
    if (tty) {
      process.stderr.write(`\r  checked ${verdicts.size}/${sites.size}`);
    }
  };
  await Promise.all(
    [...byHost.values()].map(async (urls) => {
      const host: Host = { pausedUntil: 0, limited: 0 };
      let i = 0;
      const worker = async (): Promise<void> => {
        while (i < urls.length) {
          const url = urls[i] ?? "";
          i += 1;
          // oxlint-disable-next-line eslint/no-await-in-loop -- a host's queue is drained by a few workers
          const v = await check(url, host, gate);
          verdicts.set(url, v);
          cache[url] = { ...v, at: Date.now() };
          progress();
        }
      };
      await Promise.all(Array.from({ length: Math.min(HOST_LIMIT, urls.length) }, worker));
    }),
  );
  if (tty) {
    process.stderr.write("\r\u001B[K");
  }
  await writeFile(CACHE_FILE, `${JSON.stringify(cache, null, 1)}\n`);

  const of = (kind: Kind): [string, Verdict][] =>
    [...verdicts].filter(([, v]) => v.kind === kind).toSorted(([a], [b]) => a.localeCompare(b));
  const list = (kind: Kind, label: string): void => {
    const rows = of(kind);
    if (rows.length === 0) {
      return;
    }
    console.log(`${label} (${rows.length})`);
    for (const [url, v] of rows) {
      console.log(`  ${v.detail.padEnd(7)} ${url}`);
      for (const s of sites.get(url) ?? []) {
        console.log(`          ${s.file}:${s.line}`);
      }
    }
  };
  list("dead", "dead");
  list("error", "server error / timeout");
  if (verbose) {
    list("blocked", "refused to answer (401/403/429)");
  } else {
    const blocked = new Map<string, number>();
    for (const [url] of of("blocked")) {
      const { host } = new URL(url);
      blocked.set(host, (blocked.get(host) ?? 0) + 1);
    }
    if (blocked.size > 0) {
      const hosts = [...blocked].toSorted((a, b) => b[1] - a[1]).map(([h, n]) => `${h} ${n}`);
      console.log(`refused to answer, unverified (-v lists them): ${hosts.join(", ")}`);
    }
  }
  const secs = Math.round((Date.now() - started) / 1000);
  console.log(`checked ${sites.size - reused} of ${sites.size} URLs (${reused} cached) in ${secs}s`);
  if (of("dead").length > 0) {
    process.exitCode = 1;
  }
}

await main();
