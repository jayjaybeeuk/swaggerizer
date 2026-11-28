import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { checkChanges, createSwaggerizer, generate, pull, type SwaggerizerConfig } from "../src/index";
import { mergeHeaders } from "../src/headers";

const cli = path.join(__dirname, "..", "dist", "cli.js");

const spec = {
  openapi: "3.0.0",
  info: { title: "Pets", version: "1.0.0" },
  paths: { "/pets": { get: { operationId: "listPets", responses: { "200": { description: "ok" } } } } }
};

/** Runs the built CLI in `cwd`; resolves once `done()` is true (then kills it) or the process exits. */
function runCli(args: string[], cwd: string, done: () => boolean): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, NO_COLOR: "1" } });
    let output = "";
    child.stdout.on("data", d => (output += d));
    child.stderr.on("data", d => (output += d));
    const timer = setInterval(() => {
      if (done()) child.kill();
    }, 25);
    const deadline = setTimeout(() => {
      child.kill();
      reject(new Error(`swaggerizer ${args[0]} timed out:\n${output}`));
    }, 30000);
    child.on("exit", code => {
      clearInterval(timer);
      clearTimeout(deadline);
      resolve({ code, output });
    });
  });
}

describe("mergeHeaders", () => {
  test("later bags win and names compare case-insensitively", () => {
    assert.deepEqual(mergeHeaders({ Authorization: "a", Accept: "x" }, undefined, { authorization: "b" }), { Accept: "x", authorization: "b" });
  });
});

describe("request headers for spec URLs: -H > spec `headers` > top-level `headers`", () => {
  let upstream: http.Server;
  let url: string;
  let tmp: string;
  /** Every Authorization value the upstream received, raw (a duplicate would show up joined). */
  let seen: string[] = [];

  before(async () => {
    upstream = http.createServer((req, res) => {
      const raw = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === "authorization").length;
      seen.push(raw > 1 ? `${raw} authorization headers` : String(req.headers.authorization));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(spec));
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()));
    url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v3/api-docs`;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-headers-"));
  });

  after(() => upstream.close());

  beforeEach(() => {
    seen = [];
  });

  async function project(config: SwaggerizerConfig): Promise<string> {
    const dir = await fs.mkdtemp(path.join(tmp, "p-"));
    await fs.writeFile(path.join(dir, "swaggerizer.config.json"), JSON.stringify(config));
    return dir;
  }

  const topLevel = (): SwaggerizerConfig => ({ headers: { Authorization: "Bearer from-config" }, specs: { pets: { source: url } } });
  const perSpec = (): SwaggerizerConfig => ({
    headers: { Authorization: "Bearer from-config" },
    specs: { pets: { source: url, file: "specs/pets.json", headers: { Authorization: "Bearer from-spec" } } }
  });
  const flag = ["-H", "authorization: Bearer from-cli"];

  for (const [name, config] of [
    ["top-level", topLevel],
    ["per-spec", perSpec]
  ] as const) {
    test(`diff: -H wins over ${name} headers`, async () => {
      const cwd = await project(config());
      const { code, output } = await runCli(["diff", "--output", "api", ...flag], cwd, () => false);
      assert.equal(code, 0, output);
      assert.deepEqual(seen, ["Bearer from-cli"]);
    });

    test(`pull: -H wins over ${name} headers`, async () => {
      const cwd = await project(config());
      const { code, output } = await runCli(["pull", ...flag], cwd, () => false);
      assert.equal(code, 0, output);
      assert.deepEqual(seen, ["Bearer from-cli"]);
    });

    test(`generate: -H wins over ${name} headers`, async () => {
      const cwd = await project(config());
      // Stop once the spec has been fetched: orval itself is not what is under test.
      await runCli(["generate", "--output", "api", "--yes", ...flag], cwd, () => seen.length > 0);
      assert.ok(seen.length > 0);
      assert.deepEqual([...new Set(seen)], ["Bearer from-cli"]);
    });

    test(`serve: -H wins over ${name} headers`, async () => {
      const cwd = await project(config());
      await runCli(["serve", "--port", "0", "--host", "127.0.0.1", "--silent", ...flag], cwd, () => seen.length > 0);
      assert.ok(seen.length > 0);
      assert.deepEqual([...new Set(seen)], ["Bearer from-cli"]);
    });
  }

  test("without -H, a spec's own headers win over the top-level ones (diff and pull)", async () => {
    const cwd = await project(perSpec());
    assert.equal((await runCli(["diff", "--output", "api"], cwd, () => false)).code, 0);
    assert.equal((await runCli(["pull"], cwd, () => false)).code, 0);
    assert.deepEqual(seen, ["Bearer from-spec", "Bearer from-spec"]);
  });

  test("programmatic headers win too: checkChanges, generate, pull and the server", async () => {
    const config = perSpec();
    const headers = { AUTHORIZATION: "Bearer from-caller" };
    const out = path.join(await project(config), "api");
    await checkChanges(undefined, out, config, headers);
    await generate({ config, output: out, headers, check: true, silent: true });
    const cwd = process.cwd();
    process.chdir(path.dirname(out));
    try {
      await pull({ config, headers, silent: true });
    } finally {
      process.chdir(cwd);
    }
    const sw = createSwaggerizer({ silent: true, headers });
    await sw.loadConfig({ ...config, specs: { pets: { source: url, headers: config.specs.pets.headers } } });
    await sw.close();
    assert.deepEqual(seen, Array(4).fill("Bearer from-caller"));
  });
});
