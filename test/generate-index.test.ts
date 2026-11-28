/*
 * The aggregate index.ts must point at the client module orval actually wrote, whatever the
 * client and mode (issue #12): angular writes `<id>.service.ts`, tags-split writes per-tag folders.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { generate } from "../src/index";

const root = path.join(__dirname, "..");
const petstore = path.join(root, "example_specs", "petstore.yaml");
const runtimeImport = `./${path.relative(process.cwd(), path.join(root, "src", "msw")).split(path.sep).join("/")}`;

/** Relative module specifiers in `export … from` / `import … from` statements. */
function relativeSpecifiers(source: string): string[] {
  return [...source.matchAll(/from "(\.[^"]+)"/g)].map(m => m[1]);
}

/** Type-checks the index (and everything it reaches) and returns the diagnostics, per file. */
function typeCheck(indexFile: string): Array<{ file: string | undefined; message: string }> {
  const program = ts.createProgram([indexFile], {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    types: []
  });
  return ts.getPreEmitDiagnostics(program).map(d => ({
    file: d.file?.fileName,
    message: `${d.file ? path.basename(d.file.fileName) + ": " : ""}${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`
  }));
}

describe("index.ts client re-exports", () => {
  let tmp: string;

  before(async () => {
    // Inside the repo so the generated code resolves msw / @faker-js/faker from node_modules.
    const cache = path.join(root, "node_modules", ".cache");
    await fs.mkdir(cache, { recursive: true });
    tmp = await fs.mkdtemp(path.join(cache, "swaggerizer-index-"));
  });

  after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function generateInto(name: string, options: { client?: string; orval?: Record<string, unknown> }) {
    const out = path.join(tmp, name);
    await generate({ specs: petstore, output: out, silent: true, yes: true, runtimeImport, ...options });
    const indexFile = path.join(out, "index.ts");
    const index = await fs.readFile(indexFile, "utf8");
    for (const spec of relativeSpecifiers(index)) {
      assert.ok(existsSync(path.join(out, `${spec}.ts`)), `${spec} (imported by index.ts) exists`);
    }
    return { out, indexFile, index };
  }

  test("default fetch client re-exports <id>.ts and compiles", async () => {
    const { indexFile, index } = await generateInto("fetch", {});
    assert.match(index, /export \* as petstore from "\.\/petstore\/petstore";/);
    assert.deepEqual(typeCheck(indexFile).map(d => d.message), []);
  });

  test("--client angular re-exports <id>.service.ts", async () => {
    const { indexFile, index } = await generateInto("angular", { client: "angular" });
    assert.match(index, /export \* as petstore from "\.\/petstore\/petstore\.service";/);
    // @angular/* is not installed here, so only the index's own imports are checked.
    assert.deepEqual(typeCheck(indexFile).filter(d => d.file === indexFile).map(d => d.message), []);
  });

  test("orval mode tags-split re-exports orval's per-spec index and compiles", async () => {
    const { indexFile, index } = await generateInto("tags-split", { orval: { mode: "tags-split" } });
    assert.match(index, /export \* as petstore from "\.\/petstore\/index";/);
    assert.deepEqual(typeCheck(indexFile).map(d => d.message), []);
  });

  test("orval mode tags has no single client module, so the namespace export is left out", async () => {
    const { indexFile, index } = await generateInto("tags", { orval: { mode: "tags" } });
    assert.doesNotMatch(index, /export \* as petstore/);
    assert.match(index, /\/\/ petstore: orval wrote no single client module/);
    assert.match(index, /export function createMocks/);
    assert.deepEqual(typeCheck(indexFile).map(d => d.message), []);
  });
});
