/* include/exclude (#71), per-operation defaults (#72) and createSwaggerizerFromConfig (#73). */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setupServer } from "msw/node";
import {
  CONTRACT_FILE,
  analyseSpecFile,
  applyDefaults,
  checkChanges,
  createSwaggerizer,
  createSwaggerizerFromConfig,
  generate,
  loadConfig,
  pull,
  type SwaggerizerConfig,
  type SwaggerizerManifest
} from "../src/index";
import { filterDocument } from "../src/filter";
import { createSwaggerizerMocks } from "../src/msw";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ description: "ok", content: { "application/json": { schema } } });

const spec = {
  openapi: "3.0.3",
  info: { title: "Shop", version: "1.0.0" },
  paths: {
    "/pets": {
      get: { operationId: "listPets", responses: { "200": json({ type: "array", items: ref("Pet") }) } },
      post: {
        operationId: "addPet",
        requestBody: { required: true, content: { "application/json": { schema: ref("NewPet") } } },
        responses: { "201": json(ref("Pet")) }
      }
    },
    "/pets/{petId}": {
      parameters: [{ name: "petId", in: "path", required: true, schema: { type: "string" } }],
      get: { operationId: "getPet", responses: { "200": json(ref("Pet")), "404": json(ref("Problem")) } }
    },
    "/pets/mine": { get: { operationId: "myPets", responses: { "200": json(ref("Mine")) } } }
  },
  components: {
    schemas: {
      Pet: { type: "object", properties: { id: { type: "integer" }, owner: ref("Owner") } },
      Owner: { type: "object", properties: { pets: { type: "array", items: ref("Pet") } } },
      NewPet: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
      Problem: { type: "object", properties: { message: { type: "string" } } },
      Mine: { type: "object" }
    }
  }
};

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-features-"));
}

async function serverOn(listener: http.RequestListener): Promise<{ url: string; close: () => void }> {
  const server = http.createServer(listener);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    }
  };
}

async function call(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: res.status, headers: res.headers, json: body };
}

const post = (url: string, body: unknown) =>
  call(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** A host app: the mock as middleware, and everything it passes on answered as "host". */
const hostApp = (handler: (req: http.IncomingMessage, res: http.ServerResponse, next: () => void) => void) =>
  serverOn((req, res) =>
    handler(req, res, () => {
      let body = "";
      req.on("data", chunk => (body += chunk));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ host: true, url: req.url, body }));
      });
    })
  );

describe("include / exclude (#71)", () => {
  let dir: string;
  let file: string;

  before(async () => {
    dir = await tmpDir();
    file = path.join(dir, "shop.json");
    await fs.writeFile(file, JSON.stringify(spec));
  });

  test("keeps the named operations and only the components they use", async () => {
    const loaded = await analyseSpecFile(file, "shop", { include: ["listPets"] });
    assert.deepEqual(loaded.operations.map(o => o.operationId), ["listPets"]);
    assert.deepEqual(Object.keys(loaded.doc.components.schemas).sort(), ["Owner", "Pet"]);
    assert.deepEqual(Object.keys(loaded.contract.operations), ["GET /pets"]);
    assert.equal(loaded.removed?.length, 3);
    assert.deepEqual(loaded.warnings, []);
  });

  test('takes "METHOD /route", applies exclude after include and reports unmatched entries', async () => {
    const loaded = await analyseSpecFile(file, "shop", {
      include: ["GET /pets", "getPet", "nope"],
      exclude: ["GET /pets/{petId}", "gone"]
    });
    assert.deepEqual(loaded.operations.map(o => o.operationId), ["listPets"]);
    assert.deepEqual(loaded.warnings, ["include entry 'nope' matches no operation", "exclude entry 'gone' matches no operation"]);
  });

  test("rejects a list that is not a list of strings", () => {
    assert.throws(() => filterDocument(spec, { include: "listPets" as any }), /`include` must be a list/);
  });

  test("copies in a schema that lives under a removed operation, recursion included", () => {
    const shared = "#/paths/~1a/get/responses/200/content/application~1json/schema";
    const { doc } = filterDocument(
      {
        openapi: "3.0.3",
        paths: {
          "/a": { get: { responses: { "200": json({ type: "object", properties: { child: { $ref: shared } } }) } } },
          "/b": { get: { responses: { "200": json({ $ref: shared }) } } }
        }
      },
      { exclude: ["GET /a"] }
    );
    const schema = doc.paths["/b"].get.responses["200"].content["application/json"].schema;
    assert.equal(schema.type, "object");
    assert.equal(schema.properties.child.$ref, "#/paths/~1b/get/responses/200/content/application~1json/schema");
  });

  test("keeps discriminator subtypes, in Swagger 2 too", () => {
    const { doc } = filterDocument(
      {
        swagger: "2.0",
        paths: {
          "/a": { get: { operationId: "a", responses: { "200": { schema: { $ref: "#/definitions/Animal" } } } } },
          "/b": { get: { operationId: "b", responses: { "200": { schema: { $ref: "#/definitions/Unused" } } } } }
        },
        definitions: {
          Animal: { type: "object", discriminator: "kind", properties: { kind: { type: "string" } } },
          Dog: { allOf: [{ $ref: "#/definitions/Animal" }, { type: "object" }] },
          Unused: { type: "object" }
        }
      },
      { include: ["a"] }
    );
    assert.deepEqual(Object.keys(doc.definitions).sort(), ["Animal", "Dog"]);
  });

  test("serves only what is left; the rest goes to fallback, even under a mocked {param} route", async () => {
    const real = await serverOn((req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ real: req.url }));
    });
    const sw = createSwaggerizer({ silent: true, fallback: real.url });
    await sw.loadConfig({ specs: { shop: { file, exclude: ["myPets", "addPet"] } } });
    const app = await serverOn(sw.handler);
    try {
      assert.equal((await call(`${app.url}/pets`)).headers.get("x-swaggerizer-scenario"), "200:generated");
      assert.equal((await call(`${app.url}/pets/7`)).headers.get("x-swaggerizer-scenario"), "200:generated");
      assert.deepEqual((await call(`${app.url}/pets/mine`)).json, { real: "/pets/mine" });
      assert.deepEqual((await post(`${app.url}/pets`, {})).json, { real: "/pets" });
      assert.deepEqual(sw.getState().operations.map(o => o.operationId).sort(), ["getPet", "listPets"]);
    } finally {
      app.close();
      real.close();
      await sw.close();
    }
  });

  test("passes the rest to next() when embedded", async () => {
    const sw = createSwaggerizer({ silent: true });
    await sw.loadConfig({ specs: { shop: { file, include: ["listPets"] } } });
    const app = await hostApp(sw.handler);
    try {
      assert.equal((await call(`${app.url}/pets/7`)).json.host, true);
    } finally {
      app.close();
      await sw.close();
    }
  });

  test("the MSW runtime lets removed operations through to the real API", async () => {
    const loaded = await analyseSpecFile(file, "shop", { exclude: ["myPets"] });
    const manifest: SwaggerizerManifest = {
      specId: "shop",
      basePaths: [],
      operations: loaded.operations,
      removed: loaded.removed
    };
    const real = await serverOn((req, res) => res.end(JSON.stringify({ real: req.url })));
    const msw = setupServer(...createSwaggerizerMocks({ manifests: [manifest], storageKey: false }).handlers);
    msw.listen({ onUnhandledRequest: "bypass" });
    try {
      assert.deepEqual((await call(`${real.url}/pets/mine`)).json, { real: "/pets/mine" });
      assert.equal((await call(`${real.url}/pets/7`)).headers.get("x-swaggerizer-scenario"), "200:generated");
    } finally {
      msw.close();
      real.close();
    }
  });

  test("generate writes and snapshots only those operations, and diff agrees", async () => {
    const output = path.join(dir, "out");
    const config: SwaggerizerConfig = { specs: { shop: { file, include: ["listPets", "typo"] } } };
    await generate({ config, output, silent: true });
    const snapshot = JSON.parse(await fs.readFile(path.join(output, "shop", CONTRACT_FILE), "utf8"));
    assert.deepEqual(Object.keys(snapshot.operations), ["GET /pets"]);
    const client = await fs.readFile(path.join(output, "shop", "shop.ts"), "utf8");
    assert.match(client, /listPets/);
    assert.doesNotMatch(client, /getPet|addPet/);
    const models = await fs.readdir(path.join(output, "shop", "model"));
    assert.ok(models.includes("pet.ts"));
    assert.ok(!models.includes("problem.ts"));

    const { specs, reports } = await checkChanges(undefined, output, config);
    assert.equal(reports[0].changes.length, 0);
    assert.deepEqual(specs[0].warnings, ["include entry 'typo' matches no operation"]);
  });

  test("pull saves a trimmed file (JSON or YAML) that loads without false warnings", async () => {
    const api = await serverOn((_req, res) => res.end(JSON.stringify(spec)));
    const filter = { exclude: ["myPets", "typo"] };
    try {
      for (const ext of ["json", "yaml"]) {
        const target = path.join(dir, `pulled-${ext}.${ext}`);
        const source = `${api.url}/api-docs`;
        const config: SwaggerizerConfig = { specs: { shop: { source, file: target, ...filter } } };
        const first = await pull({ config, silent: true });
        assert.deepEqual(first.failed, []);
        assert.equal(first.pulled[0].changed, true);
        assert.doesNotMatch(await fs.readFile(target, "utf8"), /\$ref.*Mine|Mine:|"Mine"/);
        assert.equal((await pull({ config, silent: true })).pulled[0].changed, false);

        const loaded = await analyseSpecFile(target, "shop", filter);
        assert.equal(loaded.operations.length, 3);
        assert.deepEqual(loaded.warnings, ["exclude entry 'typo' matches no operation"]);
        // The server still knows about the trimmed route, so `/pets/{petId}` does not swallow it.
        assert.deepEqual(loaded.removed, [{ method: "get", route: "/pets/mine", operationId: "myPets" }]);

        const widened = await analyseSpecFile(target, "shop", { include: ["myPets"] });
        assert.match(widened.warnings[0], /trimmed: run `swaggerizer pull`/);
      }
    } finally {
      api.close();
    }
  });
});

describe("per-operation default mode (#72)", () => {
  let dir: string;
  let file: string;

  before(async () => {
    dir = await tmpDir();
    file = path.join(dir, "shop.json");
    await fs.writeFile(file, JSON.stringify(spec));
  });

  const config = (extra: Record<string, unknown> = {}): SwaggerizerConfig => ({
    specs: { shop: { file, defaults: { listPets: { mode: "proxy" }, "POST /pets": { mode: "proxy" } }, ...extra } }
  });

  test("starts as proxy, calls next() with no upstream, switches to a spec response and resets", async () => {
    let handled = 0;
    const sw = createSwaggerizer({ silent: true, validate: "enforce", stateFile: path.join(dir, "state.json") });
    await sw.loadConfig(config({ handlers: { listPets: ({ json: reply }: any) => (handled++, reply([{ id: 9 }])) } }));
    const app = await hostApp(sw.handler);
    const op = () => sw.getState().operations.find(o => o.operationId === "listPets")!;
    try {
      assert.deepEqual([op().mode, op().modified], ["proxy", false]);
      assert.deepEqual((await call(`${app.url}/pets?x=1`)).json, { host: true, url: "/pets?x=1", body: "" });
      // The body is still there for the host app, so nothing was read or validated.
      assert.equal((await post(`${app.url}/pets`, { nope: true })).json.body, '{"nope":true}');
      assert.equal(handled, 0);

      sw.select({ method: "get", route: "/pets", code: "200" });
      assert.deepEqual([op().mode, op().modified], ["mock", true]);
      assert.deepEqual((await call(`${app.url}/pets`)).json, [{ id: 9 }]);

      // The choice survives a restart even though "mock" is the usual default.
      const restarted = createSwaggerizer({ silent: true, stateFile: path.join(dir, "state.json") });
      await restarted.loadConfig(config());
      assert.equal(restarted.getState().operations.find(o => o.operationId === "listPets")!.mode, "mock");

      sw.reset();
      assert.deepEqual([op().mode, op().modified], ["proxy", false]);

      // For one request only.
      const once = await call(`${app.url}/pets`, { headers: { "X-Swaggerizer-Scenario": "200" } });
      assert.deepEqual(once.json.length > 0 && !once.json.host, true);
    } finally {
      app.close();
      await sw.close();
    }
  });

  test("uses an upstream when there is one; proxy: false ignores it; without next() it is a 502", async () => {
    const real = await serverOn((_req, res) => res.end(JSON.stringify({ real: true })));
    const sw = createSwaggerizer({ silent: true, proxy: real.url });
    await sw.loadConfig(config());
    const never = createSwaggerizer({ silent: true, proxy: real.url });
    await never.loadConfig(config({ proxy: false }));
    const withUpstream = await hostApp(sw.handler);
    const embedded = await hostApp(never.handler);
    const alone = await serverOn(never.handler);
    try {
      assert.deepEqual((await call(`${withUpstream.url}/pets`)).json, { real: true });
      assert.equal((await call(`${embedded.url}/pets`)).json.host, true);
      assert.equal((await call(`${alone.url}/pets`)).status, 502);
      assert.equal(never.getState().specs[0].proxyTarget, undefined);
    } finally {
      for (const s of [real, withUpstream, embedded, alone]) s.close();
      await sw.close();
      await never.close();
    }
  });

  test("warns about unmatched entries and rejects other modes", async () => {
    const sw = createSwaggerizer({ silent: true });
    await sw.loadConfig(config({ defaults: { typo: { mode: "proxy" } } }));
    assert.deepEqual(sw.getState().specs[0].warnings, ["defaults entry 'typo' matches no operation"]);
    assert.throws(() => applyDefaults([], { listPets: { mode: "custom" as any } }), /must be "mock" or "proxy"/);
  });

  test("the MSW runtime honours it, remembers a switch and resets to it", async () => {
    const loaded = await analyseSpecFile(file, "shop");
    const manifest: SwaggerizerManifest = {
      specId: "shop",
      basePaths: [],
      operations: applyDefaults(loaded.operations, { listPets: { mode: "proxy" } })
    };
    const stored = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
      removeItem: (k: string) => stored.delete(k)
    };
    const real = await serverOn((_req, res) => res.end(JSON.stringify({ real: true })));
    const mocks = createSwaggerizerMocks({ manifests: [manifest] });
    const msw = setupServer(...mocks.handlers);
    msw.listen({ onUnhandledRequest: "bypass" });
    try {
      assert.deepEqual((await call(`${real.url}/pets`)).json, { real: true });
      await mocks.select({ method: "get", route: "/pets", code: "200" });
      assert.equal((await call(`${real.url}/pets`)).headers.get("x-swaggerizer-scenario"), "200:generated");
      const reloaded = createSwaggerizerMocks({ manifests: [manifest] });
      assert.equal(reloaded.operations().find(o => o.operationId === "listPets")!.mode, "mock");
      await mocks.reset();
      assert.deepEqual((await call(`${real.url}/pets`)).json, { real: true });
    } finally {
      delete (globalThis as any).localStorage;
      msw.close();
      real.close();
    }
  });
});

describe("createSwaggerizerFromConfig (#73)", () => {
  let dir: string;
  let file: string;

  before(async () => {
    dir = await tmpDir();
    await fs.writeFile(path.join(dir, "shop.json"), JSON.stringify(spec));
    file = path.join(dir, "swaggerizer.config.json");
    await fs.writeFile(
      file,
      JSON.stringify({
        endpoint: "mocks",
        delay: 120,
        validate: "enforce",
        stateFile: "state.json",
        specs: { shop: { file: "shop.json" } }
      })
    );
  });

  after(() => fs.rm(dir, { recursive: true, force: true }));

  test("applies the top-level settings without listening", async () => {
    const sw = await createSwaggerizerFromConfig(file, { silent: true, endpoint: undefined });
    const app = await hostApp(sw.handler);
    try {
      assert.equal(sw.endpoint, "mocks");
      assert.equal(sw.getState().defaultDelay, 120);
      const started = Date.now();
      assert.equal((await call(`${app.url}/pets`)).status, 200);
      assert.ok(Date.now() - started >= 100);
      assert.equal((await post(`${app.url}/pets`, {})).status, 400);
      assert.equal((await call(`${app.url}/mocks/api/state`)).status, 200);
      sw.select({ method: "get", route: "/pets/{petId}", code: "404" });
      assert.match(await fs.readFile(path.join(dir, "state.json"), "utf8"), /404/);
    } finally {
      app.close();
      await sw.close();
    }
  });

  test("lets overrides win, and uses the config in the working directory by default", async () => {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const sw = await createSwaggerizerFromConfig(undefined, { silent: true, delay: 0, validate: "off" });
      assert.equal(sw.getState().defaultDelay, undefined);
      assert.equal(sw.getValidationInfo().mode, "off");
      await sw.close();
    } finally {
      process.chdir(cwd);
    }
    assert.ok(await loadConfig(file));
  });

  test("says so when there is no config file", async () => {
    const empty = await tmpDir();
    const cwd = process.cwd();
    process.chdir(empty);
    try {
      await assert.rejects(createSwaggerizerFromConfig(), /No swaggerizer\.config/);
    } finally {
      process.chdir(cwd);
    }
  });
});
