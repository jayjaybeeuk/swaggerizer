/* Finding and loading swaggerizer.config.{ts,mts,js,mjs,json} (Node only). */
import fs from "node:fs";
import path from "node:path";
import type { SwaggerizerConfig } from "./config";

export const CONFIG_FILES = [
  "swaggerizer.config.ts",
  "swaggerizer.config.mts",
  "swaggerizer.config.js",
  "swaggerizer.config.mjs",
  "swaggerizer.config.json"
];

export function findConfigFile(cwd = process.cwd()): string | undefined {
  for (const name of CONFIG_FILES) {
    const file = path.join(cwd, name);
    if (fs.existsSync(file)) return file;
  }
  return undefined;
}

/** Strips // and /* *\/ comments and trailing commas outside strings, so tsconfig files parse as JSON. */
export function parseJsonc(text: string): any {
  let noComments = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      noComments += c;
      if (c === "\\") {
        noComments += next ?? "";
        i++;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      noComments += c;
    } else if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      noComments += "\n";
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      noComments += c;
    }
  }
  let out = "";
  inString = false;
  for (let i = 0; i < noComments.length; i++) {
    const c = noComments[i];
    if (inString) {
      out += c;
      if (c === "\\") {
        out += noComments[i + 1] ?? "";
        i++;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j++;
      if (noComments[j] !== "}" && noComments[j] !== "]") out += c;
    } else {
      out += c;
    }
  }
  return JSON.parse(out);
}

/**
 * Module aliases from a tsconfig's `compilerOptions.paths`, so a config file can import fixtures
 * through workspace aliases such as `@online-banking/data-access/...` (Nx, path-mapped monorepos).
 */
export function aliasesFromTsconfig(tsconfigFile: string): Record<string, string> {
  if (!fs.existsSync(tsconfigFile)) return {};
  let json: any;
  try {
    json = parseJsonc(fs.readFileSync(tsconfigFile, "utf8"));
  } catch {
    return {};
  }
  const options = json?.compilerOptions || {};
  const baseDir = path.resolve(path.dirname(tsconfigFile), options.baseUrl || ".");
  const aliases: Record<string, string> = {};
  for (const [key, targets] of Object.entries<string[]>(options.paths || {})) {
    const target = Array.isArray(targets) ? targets[0] : undefined;
    if (!target) continue;
    if (key.endsWith("/*") && target.endsWith("/*")) {
      aliases[key.slice(0, -2)] = path.resolve(baseDir, target.slice(0, -2));
    } else if (!key.includes("*")) {
      aliases[key] = path.resolve(baseDir, target);
    }
  }
  return aliases;
}

export async function loadConfig(file?: string, cwd = process.cwd()): Promise<{ config: SwaggerizerConfig; file: string } | undefined> {
  const configFile = file ? path.resolve(cwd, file) : findConfigFile(cwd);
  if (!configFile) return undefined;
  if (!fs.existsSync(configFile)) throw new Error(`Config file not found: ${configFile}`);

  let config: any;
  if (configFile.endsWith(".json")) {
    config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  } else {
    const dir = path.dirname(configFile);
    const peek = fs.readFileSync(configFile, "utf8");
    const declared = /tsconfig\s*:\s*["'`]([^"'`]+)["'`]/.exec(peek)?.[1];
    const tsconfig = [declared && path.resolve(dir, declared), path.join(dir, "tsconfig.base.json"), path.join(dir, "tsconfig.json")]
      .filter((f): f is string => Boolean(f))
      .find(f => fs.existsSync(f));
    const { createJiti } = await import("jiti");
    const jiti = createJiti(configFile, {
      alias: tsconfig ? aliasesFromTsconfig(tsconfig) : {},
      interopDefault: true,
      moduleCache: false
    });
    const mod: any = await jiti.import(configFile);
    config = mod?.default ?? mod;
  }

  if (!isPlainObject(config) || !isPlainObject(config.specs)) {
    throw new Error(`${configFile} must export a config with a \`specs\` object (use defineConfig).`);
  }
  // Paths in the config are relative to the config file, not the shell.
  const dir = path.dirname(configFile);
  const rel = (p?: string) => (p && !/^https?:\/\//i.test(p) ? path.resolve(dir, p) : p);
  for (const [id, spec] of Object.entries<any>(config.specs)) {
    if (!isPlainObject(spec)) {
      throw new Error(`${configFile}: specs.${id} must be an object.`);
    }
    spec.file = rel(spec.file);
    if (!spec.file && spec.source) {
      for (const ext of ["json", "yaml", "yml"]) {
        const candidate = path.join(dir, "specs", `${id}.${ext}`);
        if (fs.existsSync(candidate)) {
          spec.file = candidate;
          break;
        }
      }
    }
    spec.output = rel(spec.output);
    spec.mocksOutput = rel(spec.mocksOutput);
    if (spec.orval && typeof spec.orval === "object") spec.orval = rebaseOrvalPaths(spec.orval, dir);
  }
  config.output = rel(config.output);
  config.stateFile = rel(config.stateFile);
  // Only "./" and "../" paths: anything else is a package specifier such as "swaggerizer/msw".
  if (typeof config.runtimeImport === "string" && /^\.\.?(?:[\\/]|$)/.test(config.runtimeImport)) {
    config.runtimeImport = path.resolve(dir, config.runtimeImport);
  }
  return { config: config as SwaggerizerConfig, file: configFile };
}

/**
 * orval `output.override` options that name a module (a path string or a `{ path, name }`
 * mutator). orval resolves them from the cwd, so they are rebased onto the config file's folder.
 * They are rebased in `override` itself and in every `override.operations` / `override.tags` entry.
 */
const ORVAL_MODULE_OPTIONS = [
  "mutator",
  "transformer",
  "formData",
  "formData.mutator",
  "formUrlEncoded",
  "paramsSerializer",
  "paramsFilter",
  "query.queryKey",
  "query.queryOptions",
  "query.mutationOptions",
  "zod.params",
  "zod.preprocess.param",
  "zod.preprocess.query",
  "zod.preprocess.header",
  "zod.preprocess.body",
  "zod.preprocess.response",
  "fetch.jsonReviver"
];

const isPlainObject = (value: unknown): value is Record<string, any> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * A module path from the config, made absolute against `dir`. Like orval, a bare path is a file
 * only when one exists there; otherwise it stays a package specifier or tsconfig alias.
 */
function rebaseModulePath(value: string, dir: string): string {
  if (path.isAbsolute(value)) return value;
  const resolved = path.resolve(dir, value);
  return /^\.\.?(?:[\\/]|$)/.test(value) || fs.existsSync(resolved) ? resolved : value;
}

function rebaseModule(value: unknown, dir: string): unknown {
  if (typeof value === "string") return rebaseModulePath(value, dir);
  if (isPlainObject(value) && typeof value.path === "string") return { ...value, path: rebaseModulePath(value.path, dir) };
  return value;
}

/** Copies `obj` with the value at a dotted `key` passed through `fn` (when every step is an object). */
function updateAt(obj: Record<string, any>, keys: string[], fn: (value: unknown) => unknown): Record<string, any> {
  const [key, ...rest] = keys;
  if (!(key in obj)) return obj;
  if (!rest.length) return { ...obj, [key]: fn(obj[key]) };
  return isPlainObject(obj[key]) ? { ...obj, [key]: updateAt(obj[key], rest, fn) } : obj;
}

function rebaseOverride(override: Record<string, any>, dir: string): Record<string, any> {
  let out = override;
  for (const option of ORVAL_MODULE_OPTIONS) out = updateAt(out, option.split("."), value => rebaseModule(value, dir));
  return out;
}

/** Rebases the module paths in a spec's `orval` options onto `dir` (see ORVAL_MODULE_OPTIONS). */
function rebaseOrvalPaths(orval: Record<string, unknown>, dir: string): Record<string, unknown> {
  if (!isPlainObject(orval.override)) return orval;
  let override = rebaseOverride(orval.override, dir);
  for (const group of ["operations", "tags"]) {
    if (!isPlainObject(override[group])) continue;
    const entries = Object.entries<any>(override[group]).map(([key, value]) => [key, isPlainObject(value) ? rebaseOverride(value, dir) : value]);
    override = { ...override, [group]: Object.fromEntries(entries) };
  }
  return { ...orval, override };
}
