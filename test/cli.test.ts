import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli";

const root = path.join(__dirname, "..");
const exampleSpecs = path.join(root, "example_specs");
const exampleNext = path.join(root, "example_specs_next");

async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result?: T; error?: unknown; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: any[]) => {
    stdout += args.map(String).join(" ") + "\n";
  };
  console.error = (...args: any[]) => {
    stderr += args.map(String).join(" ") + "\n";
  };
  try {
    const result = await fn();
    return { result, stdout, stderr };
  } catch (error) {
    return { error, stdout, stderr };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("CLI run()", () => {
  test("diff reports text and JSON output and sets exitCode on threshold breach", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-cli-diff-"));
    const cwd = process.cwd();
    const prevExit = process.exitCode;
    const prevQuiet = process.env.SWAGGERIZER_QUIET;
    try {
      process.chdir(tmp);
      process.exitCode = 0;

      // Without specs or config -> throws helpful error
      const missing = await captureConsole(() => run(["node", "swaggerizer", "diff"]));
      assert.match(String(missing.error), /Pass --folder/);

      // Diff against empty output (first generation -> info only -> exitCode 0 for default breaking)
      const textRun = await captureConsole(() =>
        run(["node", "swaggerizer", "diff", "--folder", path.join(exampleSpecs, "petstore.yaml"), "--output", path.join(tmp, "out")])
      );
      assert.equal(textRun.error, undefined);
      assert.match(textRun.stdout, /Petstore/);
      assert.equal(process.exitCode, 0);

      // JSON output with --fail-on any sets exitCode 1
      const jsonRun = await captureConsole(() =>
        run(["node", "swaggerizer", "diff", "--folder", path.join(exampleSpecs, "petstore.yaml"), "--output", path.join(tmp, "out"), "--json", "--fail-on", "any"])
      );
      assert.equal(jsonRun.error, undefined);
      const reports = JSON.parse(jsonRun.stdout);
      assert.equal(reports[0].specId, "petstore");
      assert.equal(process.exitCode, 1);
    } finally {
      process.chdir(cwd);
      process.exitCode = prevExit;
      if (prevQuiet === undefined) delete process.env.SWAGGERIZER_QUIET;
      else process.env.SWAGGERIZER_QUIET = prevQuiet;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("generate runs with --yes and sets exitCode 1 when blocked by breaking changes", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-cli-gen-"));
    const cwd = process.cwd();
    const prevExit = process.exitCode;
    try {
      process.chdir(tmp);
      const specFile = path.join(tmp, "petstore.yaml");
      await fs.copyFile(path.join(exampleSpecs, "petstore.yaml"), specFile);
      const outDir = path.join(tmp, "api");

      process.exitCode = 0;
      const gen1 = await captureConsole(() =>
        run(["node", "swaggerizer", "generate", "--folder", specFile, "--output", outDir, "--no-mock", "--yes"])
      );
      assert.equal(gen1.error, undefined);
      assert.equal(process.exitCode, 0);

      // Introduce breaking changes -> non-TTY confirm() returns false -> exitCode 1
      await fs.copyFile(path.join(exampleNext, "petstore.yaml"), specFile);
      const gen2 = await captureConsole(() =>
        run(["node", "swaggerizer", "generate", "--folder", specFile, "--output", outDir, "--no-mock"])
      );
      assert.equal(gen2.error, undefined);
      assert.equal(process.exitCode, 1);
    } finally {
      process.chdir(cwd);
      process.exitCode = prevExit;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("pull requires a config file, refreshes specs with -H headers, and flags failures", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-cli-pull-"));
    const cwd = process.cwd();
    const prevExit = process.exitCode;
    const seenHeaders: Array<string | undefined> = [];
    let status = 200;
    const upstream = http.createServer((req, res) => {
      seenHeaders.push(req.headers.authorization);
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(
        status === 200
          ? JSON.stringify({ openapi: "3.0.3", info: { title: "P", version: "1.0.0" }, paths: {} })
          : "error"
      );
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/spec`;

    try {
      process.chdir(tmp);
      process.exitCode = 0;

      // Without a config file -> throws
      const noCfg = await captureConsole(() => run(["node", "swaggerizer", "pull"]));
      assert.match(String(noCfg.error), /needs a swaggerizer\.config\.ts/);

      const cfgFile = path.join(tmp, "swaggerizer.config.json");
      await fs.writeFile(
        cfgFile,
        JSON.stringify({ specs: { pets: { source: url, file: "specs/pets.json" } } })
      );

      const ok = await captureConsole(() =>
        run(["node", "swaggerizer", "pull", "pets", "-H", "Authorization: Bearer abc", "-H", "malformed"])
      );
      assert.equal(ok.error, undefined);
      assert.deepEqual(seenHeaders, ["Bearer abc"]);
      assert.equal(process.exitCode, 0);

      // Upstream error -> exitCode 1
      status = 500;
      const fail = await captureConsole(() => run(["node", "swaggerizer", "pull"]));
      assert.equal(fail.error, undefined);
      assert.equal(process.exitCode, 1);
    } finally {
      process.chdir(cwd);
      process.exitCode = prevExit;
      upstream.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("serve starts a mock server from --folder and can be closed cleanly", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-cli-serve-"));
    const cwd = process.cwd();
    const created: http.Server[] = [];
    const origCreateServer = http.createServer;
    (http as any).createServer = (...args: any[]) => {
      const server = (origCreateServer as any)(...args);
      created.push(server);
      return server;
    };
    try {
      process.chdir(tmp);
      const res = await captureConsole(() =>
        run([
          "node",
          "swaggerizer",
          "serve",
          "--folder",
          path.join(exampleSpecs, "petstore.yaml"),
          "--port",
          "0",
          "--host",
          "127.0.0.1",
          "--no-ui",
          "--silent"
        ])
      );
      assert.equal(res.error, undefined);
      assert.equal(created.length, 1);
      const port = (created[0].address() as { port: number }).port;
      const mockRes = await fetch(`http://127.0.0.1:${port}/pets`);
      assert.equal(mockRes.status, 200);
    } finally {
      (http as any).createServer = origCreateServer;
      for (const s of created) {
        s.closeAllConnections?.();
        await new Promise<void>(resolve => s.close(() => resolve()));
      }
      process.chdir(cwd);
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
