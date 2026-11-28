import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

// Loads every `exports` entry of the built package the way a consumer would: a plain `node`
// child process (no tsx loader) resolving the package by its own name (self-reference), so
// Node's real ESM and CJS resolvers run against dist/ and its bare dependency specifiers.
const root = path.join(__dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

const env = { ...process.env };
delete env.NODE_OPTIONS;

function run(args: string[]) {
  try {
    return execFileSync(process.execPath, args, { cwd: root, env, encoding: "utf8", stdio: "pipe" });
  } catch (err: any) {
    assert.fail(`node ${args.join(" ")} failed:\n${err.stderr || err.message}`);
  }
}

const entries = Object.entries(pkg.exports as Record<string, unknown>).filter(
  ([, target]) => typeof target === "object" && target !== null
);

describe("package exports load from dist/", () => {
  test("every conditional export is covered", () => {
    assert.ok(entries.length > 0);
  });

  for (const [subpath, target] of entries) {
    const specifier = subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
    const { import: esm, require: cjs } = target as { import?: string; require?: string };

    if (esm) {
      test(`import("${specifier}") -> ${esm}`, () => {
        const out = run([
          "--input-type=module",
          "-e",
          `const m = await import(${JSON.stringify(specifier)}); console.log(Object.keys(m).length);`
        ]);
        assert.ok(Number(out.trim()) > 0, `${specifier} (ESM) has no exports`);
      });
    }

    if (cjs) {
      test(`require("${specifier}") -> ${cjs}`, () => {
        const out = run(["-e", `console.log(Object.keys(require(${JSON.stringify(specifier)})).length);`]);
        assert.ok(Number(out.trim()) > 0, `${specifier} (CJS) has no exports`);
      });
    }
  }
});
