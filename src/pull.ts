/* `swaggerizer pull`: refresh committed spec files from their source URLs (Node only). */
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { diffContracts, formatReport } from "./contract";
import type { SwaggerizerConfig } from "./config";
import { mergeHeaders, specRequestHeaders } from "./headers";
import { analyseSpecFile, type AnalysedSpec } from "./spec";
import { hasFilter, REMOVED_EXTENSION } from "./filter";
import type { ChangeReport } from "./types";

export interface PullOptions {
  config: SwaggerizerConfig;
  /** Directory the config file lives in; used when a spec has no `file`. */
  configDir?: string;
  /** Only these spec ids (default: every spec with a `source`). */
  only?: string[];
  /** Extra request headers, e.g. an Authorization header for a private catalogue. They win over the config's `headers`. */
  headers?: Record<string, string>;
  silent?: boolean;
  color?: boolean;
  verbose?: boolean;
  /** Report what a pull would change without writing the spec file. */
  dryRun?: boolean;
}

export interface PullResult {
  pulled: Array<{ id: string; file: string; changed: boolean; report?: ChangeReport }>;
  failed: Array<{ id: string; error: string }>;
}

/** JSON is re-indented so diffs of committed specs stay readable; YAML is kept as served. */
export function normaliseSpecText(text: string): { text: string; ext: "json" | "yaml" } {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (trimmed.startsWith("{")) {
    return { text: JSON.stringify(JSON.parse(trimmed), null, 2) + "\n", ext: "json" };
  }
  return { text: trimmed + "\n", ext: "yaml" };
}

/** The pulled document reduced to the operations `include` / `exclude` keep, noting what went. */
async function trimmedText(spec: AnalysedSpec, ext: "json" | "yaml"): Promise<string> {
  const doc = spec.removed?.length
    ? { ...spec.raw, [REMOVED_EXTENSION]: spec.removed }
    : spec.raw;
  if (ext === "json") return JSON.stringify(doc, null, 2) + "\n";
  const { dump } = await import("js-yaml");
  return dump(doc, { noRefs: true, lineWidth: -1 });
}

/** Same document, whatever the indentation, line endings or JSON/YAML style. */
async function sameDocument(a: string, b: string): Promise<boolean> {
  const { load } = await import("js-yaml");
  try {
    return isDeepStrictEqual(load(a.replace(/^\uFEFF/, "")), load(b));
  } catch {
    return false;
  }
}

/**
 * Windows refuses to rename over a file while something else has it open (a reload reading it, an
 * editor, a virus scanner), so give the holder a moment to let go.
 */
async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return fs.renameSync(from, to);
    } catch (err: any) {
      if (attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(err?.code)) throw err;
      await new Promise(resolve => setTimeout(resolve, attempt * 20));
    }
  }
}

/** Keeps temporary files apart when a check and a pull of one spec overlap. */
let pulls = 0;

export async function pull(options: PullOptions): Promise<PullResult> {
  const say = (m: string) => {
    if (!options.silent) console.log(m);
  };
  const result: PullResult = { pulled: [], failed: [] };
  // A mistyped id must fail, not pass as "nothing to pull" in a CI job.
  for (const id of options.only ?? []) {
    if (options.config.specs[id]?.source) continue;
    const error = options.config.specs[id] ? "has no `source` URL in the config" : "is not a spec in the config";
    say(`${id}: could not pull – ${error}`);
    result.failed.push({ id, error });
  }
  const entries = Object.entries(options.config.specs).filter(
    ([id, spec]) => spec.source && (!options.only?.length || options.only.includes(id))
  );
  if (entries.length === 0 && result.failed.length === 0) {
    say("Nothing to pull: no spec in the config has a `source` URL.");
    return result;
  }

  for (const [id, spec] of entries) {
    try {
      const response = await fetch(spec.source!, {
        headers: mergeHeaders(
          { Accept: "application/json, application/yaml;q=0.9, */*;q=0.5" },
          specRequestHeaders(options.config.headers, spec.headers, options.headers)
        ),
        signal: AbortSignal.timeout(30000)
      });
      if (!response.ok) throw new Error(`${spec.source} answered ${response.status}`);
      let { text, ext } = normaliseSpecText(await response.text());
      const file = path.resolve(options.configDir ?? process.cwd(), spec.file ?? path.join("specs", `${id}.${ext}`));
      const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
      const filter = { include: spec.include, exclude: spec.exclude };
      const trim = hasFilter(filter);
      const unchanged = () => {
        say(`${id}: unchanged`);
        result.pulled.push({ id, file, changed: false });
      };
      if (!trim && before === text) {
        unchanged();
        continue;
      }

      // A formatting-only difference is not worth calling out of step.
      if (options.dryRun && before !== undefined && (await sameDocument(before, text))) {
        unchanged();
        continue;
      }

      // Compare contracts so a pull says what moved, not just that bytes changed.
      // Same extension as the target so the parser picks the right format.
      const tmp = path.join(path.dirname(file), `.pulling-${process.pid}-${++pulls}-${path.basename(file)}`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, text);
      let report: ChangeReport | undefined;
      try {
        const next = await analyseSpecFile(tmp, id, filter);
        if (trim) {
          for (const warning of next.warnings.filter(w => /matches no operation/.test(w))) say(`  ! ${id}: ${warning}`);
          text = await trimmedText(next, ext);
          if (before === text || (options.dryRun && before !== undefined && (await sameDocument(before, text)))) {
            fs.rmSync(tmp, { force: true });
            unchanged();
            continue;
          }
          fs.writeFileSync(tmp, text);
        }
        if (before !== undefined) {
          try {
            const previous = await analyseSpecFile(file, id, filter);
            report = diffContracts(previous.contract, next.contract, "previous-load");
          } catch {
            // The old file did not parse: nothing meaningful to compare against.
          }
        }
      } catch (err) {
        // Never replace a working spec with one that does not parse.
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      if (options.dryRun) {
        fs.rmSync(tmp, { force: true });
        result.pulled.push({ id, file, changed: true, ...(report ? { report } : {}) });
        continue;
      }
      try {
        await replaceFile(tmp, file);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      say(before === undefined ? `${id}: saved ${path.relative(process.cwd(), file)}` : `${id}: updated ${path.relative(process.cwd(), file)}`);
      if (report) say(formatReport(report, { color: options.color, verbose: options.verbose }).replace(/^/gm, "  ") + "\n");
      result.pulled.push({ id, file, changed: true, ...(report ? { report } : {}) });
    } catch (err: any) {
      const error = err?.message ? String(err.message) : String(err);
      say(`${id}: could not pull – ${error}`);
      result.failed.push({ id, error });
    }
  }
  return result;
}
