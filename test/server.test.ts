import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { CONTRACT_FILE, analyseSpecFile, createSwaggerizer, type Swaggerizer } from "../src/index";

const specs = path.join(__dirname, "..", "example_specs");

async function startOn(sw: Swaggerizer): Promise<{ base: string; server: http.Server }> {
  const server = await sw.listen(0, "127.0.0.1");
  const address = server.address() as { port: number };
  return { base: `http://127.0.0.1:${address.port}`, server };
}

async function call(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}

const post = (url: string, body: unknown) =>
  call(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("mock server and admin API", () => {
  let sw: Swaggerizer;
  let base: string;
  let admin: string;
  let tmp: string;
  let upstream: http.Server;
  let upstreamUrl: string;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-test-"));
    upstream = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ real: true, url: req.url, method: req.method }));
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as any).port}/real`;
    sw = createSwaggerizer({ silent: true, stateFile: path.join(tmp, "state.json"), proxy: upstreamUrl });
    await sw.load(specs);
    ({ base } = await startOn(sw));
    admin = `${base}/swaggerizer`;
  });

  after(async () => {
    await sw.close();
    upstream.close();
  });

  test("serves the default example, with and without the server base path", async () => {
    for (const p of ["/pets", "/v1/pets"]) {
      const res = await call(base + p);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-swaggerizer-scenario"), "200:threePets");
      assert.equal(res.json.length, 3);
    }
  });

  test("switches with a GET link", async () => {
    const res = await call(`${admin}/api/select?method=get&route=/pets&code=500`);
    assert.equal(res.status, 200);
    assert.equal(res.json.operations[0].selectedCode, "500");
    const mock = await call(`${base}/pets`);
    assert.equal(mock.status, 500);
    assert.equal(mock.json.message, "The pet database is on fire");
  });

  test("switches with a form post and redirects back", async () => {
    const res = await fetch(`${admin}/api/select`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "method=get&route=%2Fpets%2F%7BpetId%7D&example=cat&redirect=%2Fswaggerizer%2F",
      redirect: "manual"
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/swaggerizer/");
    assert.deepEqual((await call(`${base}/pets/7`)).json, { id: 2, name: "Tom", species: "cat" });
  });

  test("accepts JSON arrays, ramlizer-style bodies, custom responses and delays", async () => {
    const many = await post(`${admin}/api/select`, [
      { method: "post", route: "/pets", code: "400", example: "missingName" },
      { method: "post", route: "/login", custom: { status: 503, body: { down: true } }, delay: 120 }
    ]);
    assert.equal(many.status, 200);
    assert.equal((await call(`${base}/pets`, { method: "POST" })).json.errorList[0].fieldName, "name");

    const started = Date.now();
    const custom = await call(`${base}/api/login`, { method: "POST" });
    assert.equal(custom.status, 503);
    assert.deepEqual(custom.json, { down: true });
    assert.ok(Date.now() - started >= 110, "delay applied");

    await post(admin, { method: "post", route: "/pets", nextResponseCode: "400", nextExampleName: "badSpecies" });
    assert.equal((await call(`${base}/pets`, { method: "POST" })).json.errorList[0].fieldName, "species");
  });

  test("rejects unknown codes and examples atomically", async () => {
    const res = await post(`${admin}/api/select`, [
      { method: "get", route: "/pets/{petId}", code: "200", example: "dog" },
      { method: "get", route: "/pets", code: "418" }
    ]);
    assert.equal(res.status, 400);
    assert.match(res.json.error, /does not declare a 418/);
    assert.deepEqual((await call(`${base}/pets/1`)).json, { id: 2, name: "Tom", species: "cat" }, "first item not applied");
  });

  test("per-request override header wins for that request only", async () => {
    const res = await call(`${base}/pets/1`, { headers: { "x-swaggerizer-scenario": "404" } });
    assert.equal(res.status, 404);
    assert.equal((await call(`${base}/pets/1`)).status, 200);
  });

  test("proxies to the real API in proxy mode", async () => {
    await call(`${admin}/api/select?method=get&route=/pets/{petId}&mode=proxy`);
    const res = await call(`${base}/v1/pets/5?x=1`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { real: true, url: "/real/pets/5?x=1", method: "GET" });
    assert.match(res.headers.get("x-swaggerizer-proxied")!, /\/real\/pets\/5/);
  });

  test("persists choices to the state file and resets them", async () => {
    const saved = JSON.parse(await fs.readFile(path.join(tmp, "state.json"), "utf8"));
    assert.equal(saved.scenarios["get:/pets"].code, "500");
    const one = await post(`${admin}/api/reset`, { method: "get", route: "/pets" });
    assert.equal(one.json.reset, 1);
    assert.equal((await call(`${base}/pets`)).status, 200);
    await post(`${admin}/api/reset`, {});
    const state = (await call(`${admin}/api/state`)).json;
    assert.equal(state.operations.filter((o: any) => o.modified).length, 0);
  });

  test("specs can be switched off and on", async () => {
    await post(`${admin}/api/spec`, { id: "petstore", enabled: false });
    assert.equal((await call(`${base}/pets`)).status, 404);
    await post(`${admin}/api/spec`, { id: "petstore", enabled: true });
    assert.equal((await call(`${base}/pets`)).status, 200);
  });

  test("records a live request log, including entries reported by MSW", async () => {
    await post(`${admin}/api/log`, { method: "get", path: "/from-browser", status: 201, example: "dog" });
    const log = (await call(`${admin}/api/log`)).json.entries;
    const last = log[log.length - 1];
    assert.equal(last.source, "msw");
    assert.equal(last.path, "/from-browser");
    assert.ok(log.some((e: any) => e.source === "server" && e.example === "threePets"));
  });

  test("serves the admin page, the converted OpenAPI document and CORS preflights", async () => {
    const page = await call(`${admin}/`);
    assert.equal(page.status, 200);
    assert.match(page.text, /swaggerizer/);
    assert.match(page.text, /href="\/swaggerizer\/app\.css"/);
    const doc = await call(`${admin}/api/openapi/users.json`);
    assert.match(doc.json.openapi, /^3\./);
    const pre = await fetch(`${base}/pets`, { method: "OPTIONS", headers: { Origin: "http://app.test", "Access-Control-Request-Method": "POST" } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "http://app.test");
  });

  test("unmatched routes answer 404 JSON", async () => {
    const res = await call(`${base}/nothing/here`);
    assert.equal(res.status, 404);
    assert.match(res.json.error, /No operation matches GET \/nothing\/here/);
  });
});

describe("contract warnings in the server", () => {
  test("compares specs with generated snapshots and with the previous load", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-watch-"));
    const specDir = path.join(tmp, "specs");
    const genDir = path.join(tmp, "generated");
    await fs.mkdir(specDir);
    await fs.copyFile(path.join(specs, "petstore.yaml"), path.join(specDir, "petstore.yaml"));

    // Snapshot of an older contract that still had a DELETE /pets/{petId} and no POST /pets.
    const current = await analyseSpecFile(path.join(specDir, "petstore.yaml"));
    const old = structuredClone(current.contract);
    delete (old.operations as any)["POST /pets"];
    old.operations["GET /legacy"] = { method: "GET", route: "/legacy", parameters: {}, responses: { "200": { contentTypes: [] } } };
    await fs.mkdir(path.join(genDir, "petstore"), { recursive: true });
    await fs.writeFile(path.join(genDir, "petstore", CONTRACT_FILE), JSON.stringify(old));

    const sw = createSwaggerizer({ silent: true, generated: genDir });
    const state = await sw.load(specDir);
    const snap = state.changes.find(c => c.baseline === "snapshot")!;
    assert.deepEqual(snap.removed, ["GET /legacy"]);
    assert.deepEqual(snap.added, ["POST /pets"]);

    // Edit the spec on disk and reload: the change since the last load is reported too.
    const source = await fs.readFile(path.join(specDir, "petstore.yaml"), "utf8");
    await fs.writeFile(path.join(specDir, "petstore.yaml"), source.replace("operationId: listPets", "operationId: getAllPets"));
    const reloaded = await sw.reload();
    const live = reloaded.changes.find(c => c.baseline === "previous-load")!;
    assert.equal(live.counts.breaking, 1);
    assert.match(live.changes[0].message, /operationId changed from 'listPets' to 'getAllPets'/);
    await sw.close();
  });

  test("a spec that fails to parse is reported without stopping the others", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-bad-"));
    await fs.copyFile(path.join(specs, "orders.yaml"), path.join(tmp, "orders.yaml"));
    await fs.writeFile(path.join(tmp, "broken.yaml"), "openapi: 3.0.0\ninfo: [unclosed\n");
    const sw = createSwaggerizer({ silent: true });
    const state = await sw.load(tmp);
    assert.ok(state.specs.find(s => s.id === "broken")!.error);
    assert.equal(state.specs.find(s => s.id === "orders")!.operationCount, 2);
    await sw.close();
  });
});

describe("request validation", () => {
  const spec = {
    openapi: "3.0.3",
    info: { title: "Things", version: "1.0.0" },
    paths: {
      "/things": {
        get: {
          operationId: "listThings",
          parameters: [
            { name: "limit", in: "query", schema: { type: "integer", maximum: 100 } },
            { name: "x-tenant", in: "header", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "ok", content: { "application/json": { example: [] } } } }
        },
        post: {
          operationId: "createThing",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/NewThing" } } }
          },
          responses: { "201": { description: "created", content: { "application/json": { example: { ok: true } } } } }
        }
      },
      "/legacy": {
        post: {
          operationId: "importLegacy",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "object", required: ["id"], properties: { id: { type: "integer" } } }
              }
            }
          },
          responses: { "201": { description: "ok", content: { "application/json": { example: { imported: true } } } } }
        }
      },
      "/things/{id}": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
        get: {
          operationId: "showThing",
          responses: { "200": { description: "ok", content: { "application/json": { example: { id: 1 } } } } }
        }
      }
    },
    components: {
      schemas: { NewThing: { type: "object", required: ["name"], properties: { name: { type: "string" } } } }
    }
  };

  let sw: Swaggerizer;
  let plain: Swaggerizer;
  let ignored: Swaggerizer;
  let base: string;
  let admin: string;
  let plainBase: string;
  let ignoredBase: string;
  let tmp: string;
  let specFile: string;
  let upstream: http.Server;
  let forwarded: string[];
  let handlerCalls = 0;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-validate-"));
    specFile = path.join(tmp, "things.json");
    await fs.writeFile(specFile, JSON.stringify(spec, null, 2));
    forwarded = [];
    upstream = http.createServer((req, res) => {
      forwarded.push(req.url!);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ real: true }));
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as any).port}`;

    sw = createSwaggerizer({
      silent: true,
      validate: "enforce",
      proxy: upstreamUrl,
      specConfigs: {
        things: {
          handlers: {
            createThing: () => {
              handlerCalls += 1;
              return undefined;
            }
          }
        }
      }
    });
    await sw.load(tmp);
    ({ base } = await startOn(sw));
    admin = `${base}/swaggerizer`;

    plain = createSwaggerizer({ silent: true });
    await plain.load(tmp);
    ({ base: plainBase } = await startOn(plain));

    ignored = createSwaggerizer({ silent: true, validate: "enforce", specConfigs: { things: { validateIgnore: ["POST /legacy"] } } });
    await ignored.load(tmp);
    ({ base: ignoredBase } = await startOn(ignored));
  });

  after(async () => {
    await sw.close();
    await plain.close();
    await ignored.close();
    upstream.close();
  });

  const tenant = { "x-tenant": "acme" };

  test("off is the default: nothing is validated and nothing is recorded", async () => {
    const res = await call(`${plainBase}/things?limit=abc`, { headers: tenant });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-swaggerizer-validation"), null);
    const log = (await call(`${plainBase}/swaggerizer/api/log`)).json.entries;
    assert.ok(log.every((entry: any) => entry.validation === undefined));
  });

  test("enforce rejects an invalid query parameter with the issues", async () => {
    const res = await call(`${base}/things?limit=abc`, { headers: tenant });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("x-swaggerizer-validation"), "failed");
    assert.equal(res.json.issues[0].location, "query.limit");
    assert.equal(res.json.operation, "GET /things");
  });

  test("enforce rejects a missing required header and a non-numeric path parameter", async () => {
    const header = await call(`${base}/things?limit=1`);
    assert.equal(header.status, 400);
    assert.equal(header.json.issues[0].location, "header.x-tenant");

    const path = await call(`${base}/things/abc`, { headers: tenant });
    assert.equal(path.status, 400);
    assert.equal(path.json.issues[0].location, "path.id");
  });

  test("a valid request is served unchanged", async () => {
    const res = await call(`${base}/things?limit=10`, { headers: tenant });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-swaggerizer-validation"), null);
  });

  test("the header overrides the mode per request, in both directions", async () => {
    const off = await call(`${base}/things?limit=abc`, { headers: { ...tenant, "x-swaggerizer-validation": "off" } });
    assert.equal(off.status, 200);

    const warn = await call(`${base}/things?limit=abc`, { headers: { ...tenant, "x-swaggerizer-validation": "warn" } });
    assert.equal(warn.status, 200);
    assert.equal(warn.headers.get("x-swaggerizer-validation"), "warning");

    const enforce = await call(`${plainBase}/things?limit=abc`, { headers: { ...tenant, "x-swaggerizer-validation": "enforce" } });
    assert.equal(enforce.status, 400);
  });

  test("the live log carries the issues for a warned request", async () => {
    await call(`${base}/things?limit=abc`, { headers: { ...tenant, "x-swaggerizer-validation": "warn" } });
    const entries = (await call(`${admin}/api/log`)).json.entries;
    const entry = entries.slice().reverse().find((item: any) => item.validation && item.status === 200);
    assert.equal(entry.validation.request[0].location, "query.limit");
    assert.equal(entry.validation.request[0].keyword, "type");
  });

  test("an invalid body is rejected before the custom handler runs", async () => {
    handlerCalls = 0;
    const missing = await call(`${base}/things`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tenant },
      body: JSON.stringify({ count: 2 })
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.issues[0].location, "body.name");
    assert.equal(handlerCalls, 0);

    const valid = await call(`${base}/things`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tenant },
      body: JSON.stringify({ name: "Nibbles" })
    });
    assert.equal(valid.status, 201);
    assert.equal(handlerCalls, 1);
  });

  test("a required body and an unparseable body are reported differently", async () => {
    const none = await call(`${base}/things`, { method: "POST", headers: tenant });
    assert.equal(none.status, 400);
    assert.equal(none.json.issues[0].keyword, "required");
    assert.equal(none.json.issues[0].location, "body");

    const broken = await call(`${base}/things`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tenant },
      body: "{nope"
    });
    assert.equal(broken.status, 400);
    assert.equal(broken.json.issues[0].keyword, "parse");
  });

  test("an unsupported media type is skipped, not failed", async () => {
    const res = await call(`${base}/things`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", ...tenant },
      body: "hello"
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("x-swaggerizer-validation"), "warning");
    const entries = (await call(`${admin}/api/log`)).json.entries;
    const entry = entries.find((item: any) => item.validation && item.validation.skipped);
    assert.equal(entry.validation.skipped, "unsupported-media-type");
  });

  test("proxy mode does not forward a request the spec forbids", async () => {
    forwarded.length = 0;
    const blocked = await call(`${base}/things/abc`, { headers: { ...tenant, "x-swaggerizer-scenario": "proxy" } });
    assert.equal(blocked.status, 400);
    assert.deepEqual(forwarded, []);

    const allowed = await call(`${base}/things/7`, { headers: { ...tenant, "x-swaggerizer-scenario": "proxy" } });
    assert.equal(allowed.status, 200);
    assert.deepEqual(forwarded, ["/things/7"]);
  });

  test("validateIgnore exempts an operation", async () => {
    const exempt = await call(`${ignoredBase}/legacy`, { method: "POST" });
    assert.equal(exempt.status, 201);
    const checked = await call(`${base}/legacy`, { method: "POST" });
    assert.equal(checked.status, 400);
  });

  test("unmatched routes keep their 404 and are not validated", async () => {
    const res = await call(`${base}/nothing/here`, { headers: tenant });
    assert.equal(res.status, 404);
    assert.match(res.json.error, /No operation matches/);
  });

  test("GET /api/validation reports the mode and which operations have schemas", async () => {
    const res = await call(`${admin}/api/validation`);
    assert.equal(res.status, 200);
    assert.equal(res.json.mode, "enforce");
    const create = res.json.operations.find((op: any) => op.key === "post:/things");
    assert.equal(create.hasRequestSchema, true);
  });

  test("reloading rebuilds the compiled schemas", async () => {
    const before = await call(`${base}/things`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tenant },
      body: "{}"
    });
    assert.equal(before.status, 400);

    const relaxed = structuredClone(spec);
    (relaxed.components.schemas.NewThing as any).required = [];
    await fs.writeFile(specFile, JSON.stringify(relaxed, null, 2));
    await post(`${admin}/api/reload`, {});
    const after = await call(`${base}/things`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tenant },
      body: "{}"
    });
    assert.equal(after.status, 201);
  });
});

describe("proxy, header encoding, and per-spec routing (#22-#25)", () => {
  test("proxy strips hop-by-hop headers and preserves multiple Set-Cookie headers (#22, #23)", async () => {
    const upstream = http.createServer((req, res) => {
      res.setHeader("Set-Cookie", ["a=1; Path=/", "b=2; Path=/"]);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ keepAlive: req.headers["keep-alive"] ?? null, custom: req.headers["x-custom"] ?? null }));
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()));
    const uPort = (upstream.address() as any).port;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-proxy-"));
    const specFile = path.join(tmp, "api.json");
    await fs.writeFile(specFile, JSON.stringify({
      openapi: "3.0.0",
      info: { title: "P", version: "1" },
      servers: [{ url: `http://127.0.0.1:${uPort}` }],
      paths: { "/ping": { get: { responses: { "200": { description: "ok" } } } } }
    }));
    const sw = createSwaggerizer({ silent: true, ui: false });
    await sw.load([specFile]);
    const srv = await sw.listen(0, "127.0.0.1");
    const port = (srv.address() as any).port;
    try {
      const res = await new Promise<{ status: number; body: any; setCookie: string[] }>((resolve, reject) => {
        const req = http.request(
          `http://127.0.0.1:${port}/ping`,
          { headers: { "X-Swaggerizer-Scenario": "proxy", "Keep-Alive": "timeout=5", "Connection": "x-custom", "X-Custom": "dropped" } },
          r => {
            const chunks: Buffer[] = [];
            r.on("data", c => chunks.push(c));
            r.on("end", () =>
              resolve({
                status: r.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                setCookie: (r.headers["set-cookie"] as string[] | undefined) ?? []
              })
            );
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { keepAlive: null, custom: null });
      assert.deepEqual(res.setCookie, ["a=1; Path=/", "b=2; Path=/"]);
    } finally {
      await sw.close();
      upstream.close();
    }
  });

  test("non-Latin-1 example names do not 400, and invalid custom header names are rejected (#24)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-hdr-"));
    const specFile = path.join(tmp, "api.json");
    await fs.writeFile(specFile, JSON.stringify({
      openapi: "3.0.0",
      info: { title: "H", version: "1" },
      paths: {
        "/things": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { examples: { "Not found \u2013 v2": { value: { ok: true } }, "Party \u{1F389}": { value: { ok: true } } } } }
              }
            }
          }
        }
      }
    }));
    const sw = createSwaggerizer({ silent: true, ui: false });
    await sw.load([specFile]);
    const srv = await sw.listen(0, "127.0.0.1");
    const port = (srv.address() as any).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/things`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("x-swaggerizer-scenario") || "", /^200:Not found %E2%80%93 v2$/);

      const emoji = await fetch(`http://127.0.0.1:${port}/things`, { headers: { "x-swaggerizer-scenario": "200:Party %F0%9F%8E%89" } });
      assert.equal(emoji.status, 200);

      const bad = await fetch(`http://127.0.0.1:${port}/swaggerizer/api/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "get", route: "/things", custom: { status: 200, headers: { "Bad Name": "v" } } })
      });
      assert.equal(bad.status, 400);
    } finally {
      await sw.close();
    }
  });

  test("base paths and aliases from one spec do not apply to another spec (#25)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-scope-"));
    const specA = path.join(tmp, "a.json");
    const specB = path.join(tmp, "b.json");
    await fs.writeFile(specA, JSON.stringify({
      openapi: "3.0.0",
      info: { title: "A", version: "1" },
      servers: [{ url: "http://127.0.0.1/v1" }],
      paths: { "/items": { get: { responses: { "200": { description: "ok" } } } } }
    }));
    await fs.writeFile(specB, JSON.stringify({
      openapi: "3.0.0",
      info: { title: "B", version: "1" },
      paths: {
        "/widgets/{wid}": {
          get: {
            parameters: [{ name: "wid", in: "path", required: true, schema: { type: "integer" } }],
            responses: { "200": { description: "ok" } }
          }
        }
      }
    }));
    const sw = createSwaggerizer({ silent: true, ui: false, validate: "enforce" });
    await sw.loadConfig({ specs: { a: { file: specA, aliases: { "/gw/": "/" } }, b: { file: specB } } });
    const srv = await sw.listen(0, "127.0.0.1");
    const port = (srv.address() as any).port;
    try {
      assert.equal((await fetch(`http://127.0.0.1:${port}/v1/widgets/5`)).status, 404);
      assert.equal((await fetch(`http://127.0.0.1:${port}/gw/widgets/5`)).status, 404);
      assert.equal((await fetch(`http://127.0.0.1:${port}/widgets/5`)).status, 200);
    } finally {
      await sw.close();
    }
  });
});

describe("watching, odd request paths and restarts (#26-#30)", () => {
  const portOf = (server: http.Server) => (server.address() as { port: number }).port;

  /** Raw `http` request, so a path such as `//pets/5` or `/pets/100%` reaches the server untouched. */
  function rawRequest(
    port: number,
    rawPath: string,
    init: { method?: string; body?: string; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: rawPath, method: init.method || "GET", headers: init.headers },
        res => {
          const chunks: Buffer[] = [];
          res.on("data", chunk => chunks.push(chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
          );
        }
      );
      req.on("error", reject);
      req.end(init.body);
    });
  }

  test("a single spec file saved by renaming over it reloads every time (#26)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-single-"));
    const specFile = path.join(tmp, "b.yaml");
    const saveAtomically = async (route: string) => {
      const temp = path.join(tmp, `.${route}.tmp`);
      await fs.writeFile(
        temp,
        `openapi: 3.0.3\ninfo: { title: B, version: 1.0.0 }\npaths:\n  /${route}:\n    get:\n      operationId: ${route}\n      responses: { "200": { description: ok } }\n`
      );
      await fs.rename(temp, specFile);
    };
    await saveAtomically("one");
    const sw = createSwaggerizer({ silent: true, watch: true });
    await sw.load([specFile]);
    const routes = () => sw.getState().operations.map(op => op.route);
    const waitFor = async (route: string) => {
      for (let i = 0; i < 60 && !routes().includes(route); i++) await new Promise(resolve => setTimeout(resolve, 50));
      return routes();
    };
    try {
      assert.deepEqual(routes(), ["/one"]);
      await saveAtomically("two");
      assert.deepEqual(await waitFor("/two"), ["/two"]);
      await saveAtomically("three");
      assert.deepEqual(await waitFor("/three"), ["/three"], "a second atomic save reloads too");
    } finally {
      await sw.close();
    }
  });

  test("a path that starts with a double slash still matches its route (#27)", async () => {
    const sw = createSwaggerizer({ silent: true, ui: false });
    await sw.load(path.join(specs, "petstore.yaml"));
    const server = await sw.listen(0, "127.0.0.1");
    try {
      const doubled = await rawRequest(portOf(server), "//pets/5");
      assert.equal(doubled.status, 200);
      assert.match(String(doubled.headers["x-swaggerizer-scenario"]), /^200:/);

      const withBase = await rawRequest(portOf(server), "//v1/pets");
      assert.equal(withBase.status, 200);

      // The matched path is the collapsed one, not a hostname.
      const missing = await rawRequest(portOf(server), "//nothing");
      assert.match(JSON.parse(missing.body).error, /No operation matches GET \/nothing/);
    } finally {
      await sw.close();
    }
  });

  test("a disabled spec stays disabled while it cannot load (#28)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-disabled-"));
    const specDir = path.join(tmp, "specs");
    const specB = path.join(specDir, "b.yaml");
    const stateFile = path.join(tmp, "state.json");
    await fs.mkdir(specDir);
    await fs.writeFile(
      path.join(specDir, "a.json"),
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "A", version: "1" },
        paths: { "/things": { get: { responses: { "200": { description: "ok" } } } } }
      })
    );
    await fs.writeFile(specB, "openapi: 3.0.0\ninfo: [unclosed\n");
    await fs.writeFile(stateFile, JSON.stringify({ scenarios: {}, disabledSpecs: ["b"] }));

    const sw = createSwaggerizer({ silent: true, ui: false, stateFile });
    await sw.load(specDir);
    const { base } = await startOn(sw);
    try {
      assert.ok(sw.getState().specs.find(spec => spec.id === "b")!.error);
      assert.equal((await call(`${base}/swaggerizer/api/select?method=get&route=/things&code=200`)).status, 200);
      const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
      assert.deepEqual(saved.disabledSpecs, ["b"], "the flag is not lost to a save");

      await fs.writeFile(
        specB,
        `openapi: 3.0.3
info: { title: B, version: 1.0.0 }
paths:
  /widgets/{id}:
    get:
      operationId: showWidget
      parameters:
        - { name: id, in: path, required: true, schema: { type: integer } }
      responses: { "200": { description: ok } }
`
      );
      await post(`${base}/swaggerizer/api/reload`, {});
      assert.equal((await call(`${base}/widgets/1`)).status, 404, "still disabled once it loads");
    } finally {
      await sw.close();
    }
  });

  test("malformed percent-encoding in a path parameter is served, not a 400 (#29)", async () => {
    const sw = createSwaggerizer({ silent: true, ui: false });
    await sw.load(path.join(specs, "petstore.yaml"));
    const server = await sw.listen(0, "127.0.0.1");
    try {
      const res = await rawRequest(portOf(server), "/v1/pets/100%");
      assert.equal(res.status, 200);
    } finally {
      await sw.close();
    }
  });

  test("an oversized admin body gets a 413 instead of a reset connection (#29)", async () => {
    const sw = createSwaggerizer({ silent: true, ui: false });
    await sw.load(path.join(specs, "petstore.yaml"));
    const server = await sw.listen(0, "127.0.0.1");
    try {
      const body = JSON.stringify({ method: "get", route: "/pets", pad: "x".repeat(6 * 1024 * 1024) });
      const res = await rawRequest(portOf(server), "/swaggerizer/api/select", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) },
        body
      });
      assert.equal(res.status, 413);
      assert.match(JSON.parse(res.body).error, /larger than 5 MB/);
    } finally {
      await sw.close();
    }
  });

  test("an oversized body is answered and the connection closed without waiting for the rest of the upload (#29)", async () => {
    const sw = createSwaggerizer({ silent: true, ui: false });
    await sw.load(path.join(specs, "petstore.yaml"));
    const server = await sw.listen(0, "127.0.0.1");
    try {
      const answer = await new Promise<{ status: number; body: string; ended: boolean; closed: boolean; sent: number; declared: number }>(
        (resolve, reject) => {
          const socket = net.connect(portOf(server), "127.0.0.1");
          const declared = 12 * 1024 * 1024;
          let raw = "";
          let sent = 0;
          let ended = false;
          let settled = false;
          const timer = setTimeout(() => {
            socket.destroy();
            if (!settled) reject(new Error("the server never answered the stalled upload"));
          }, 3000);
          const settle = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const status = Number(raw.match(/^HTTP\/1\.1 (\d{3})/)?.[1] || 0);
            resolve({ status, body: raw.slice(raw.indexOf("\r\n\r\n") + 4), ended, closed: true, sent, declared });
          };
          socket.on("connect", () => {
            socket.write(
              "POST /swaggerizer/api/select HTTP/1.1\r\n" +
                "Host: 127.0.0.1\r\n" +
                "Content-Type: application/json\r\n" +
                `Content-Length: ${declared}\r\n\r\n`
            );
            // Cross the 5 MB limit, then stall: the rest of the declared body never arrives.
            const partial = "x".repeat(6 * 1024 * 1024);
            socket.write(partial);
            sent = Buffer.byteLength(partial);
          });
          socket.on("data", chunk => (raw += chunk.toString("latin1")));
          // The server's own FIN, rather than us hanging up or the guard timer firing.
          socket.on("end", () => (ended = true));
          socket.on("close", settle);
          socket.on("error", () => (raw.includes("HTTP/1.1") ? settle() : reject(new Error("the connection failed before an answer"))));
        }
      );
      assert.ok(answer.sent < answer.declared, "the client never finished sending the body");
      assert.equal(answer.status, 413, "the 413 arrived before the rest of the upload");
      assert.match(JSON.parse(answer.body).error, /larger than 5 MB/, "the whole body arrived, untruncated");
      assert.equal(answer.ended, true, "the server closed the connection instead of waiting for the rest of the upload");
    } finally {
      await sw.close();
    }
  });

  test("the live log recovers after the server restarts (#30)", async () => {
    const first = createSwaggerizer({ silent: true, ui: false });
    await first.load(path.join(specs, "petstore.yaml"));
    const one = await startOn(first);
    for (const id of [1, 2, 3]) await call(`${one.base}/pets/${id}`);
    const log = (await call(`${one.base}/swaggerizer/api/log`)).json;
    const highWater = log.entries[log.entries.length - 1].id;
    assert.equal(highWater, 3);
    assert.ok(log.epoch, "the log names the process that produced it");
    await first.close();

    const second = createSwaggerizer({ silent: true, ui: false });
    await second.load(path.join(specs, "petstore.yaml"));
    const two = await startOn(second);
    try {
      await call(`${two.base}/pets/1`);
      await call(`${two.base}/pets/2`);
      // Ids start at 1 again, so the old high-water mark is past the newest id.
      const res = await call(`${two.base}/swaggerizer/api/log?since=${highWater}`);
      assert.ok(res.json.entries.length >= 2, "new entries are still reported");
      // The epoch lets a page notice the restart even when the new run has already logged at least
      // as many requests as its cursor, where ids alone cannot tell the runs apart.
      assert.notEqual(res.json.epoch, log.epoch);
      const replay = (await call(`${two.base}/swaggerizer/api/log?since=0`)).json.entries;
      assert.deepEqual(replay.map((entry: any) => entry.id), [1, 2], "the new run's log starts over");
    } finally {
      await second.close();
    }
  });
});
