import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createSwaggerizer, type Swaggerizer } from "../src/server";
import { LIVE_STATUS } from "../src/live";

const spec = (paths: string[], extra: Record<string, unknown> = {}) =>
  JSON.stringify(
    {
      openapi: "3.0.3",
      info: { title: "Pets", version: "1.0.0" },
      paths: Object.fromEntries(
        paths.map(p => [p, { get: { responses: { "200": { description: "ok" }, "500": { description: "no" } } } }])
      ),
      ...extra
    },
    null,
    2
  ) + "\n";

const listen = (server: http.Server) =>
  new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));

describe("pulling the live spec from the admin API", () => {
  let dir: string;
  let file: string;
  let upstream: http.Server;
  let source: string;
  let live: { status: number; body: string };
  let hits: http.IncomingHttpHeaders[];
  let sw: Swaggerizer;
  let port: number;

  before(async () => {
    upstream = http.createServer((req, res) => {
      hits.push(req.headers);
      res.statusCode = live.status;
      res.end(live.body);
    });
    source = `http://user:secret@127.0.0.1:${await listen(upstream)}/openapi.json?token=abc`;
  });
  after(() => upstream.close());

  beforeEach(async context => {
    await sw?.close();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "swaggerizer-live-"));
    file = path.join(dir, "pets.json");
    fs.writeFileSync(file, spec(["/pets", "/owners"]));
    live = { status: 200, body: spec(["/pets", "/owners"]) };
    hits = [];
    sw = createSwaggerizer({ silent: true });
    // fetch refuses credentials in a URL, so only the redaction test keeps them.
    const url = context.name.startsWith("hides") ? source : source.replace("user:secret@", "");
    await sw.loadConfig({ specs: { pets: { file, source: url } }, headers: { "x-api-key": "k" } });
    const server = await sw.listen(0, "127.0.0.1");
    port = (server.address() as { port: number }).port;
  });
  after(() => sw.close());

  const post = async (route: string, body: unknown = {}, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/swaggerizer${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body)
    });
    return { status: response.status, json: (await response.json()) as any };
  };

  test("offers a pull only for specs with both source and file, sending the configured headers", async () => {
    assert.equal(sw.getState().specs[0].pullable, true);
    await post("/api/live");
    assert.equal(hits[0]["x-api-key"], "k");

    const plain = createSwaggerizer({ silent: true });
    await plain.load(file);
    assert.equal(plain.getState().specs[0].pullable, undefined);
    await assert.rejects(async () => plain.pullLatest("pets"), /needs both/);
  });

  test("a check reports drift without writing, and ignores formatting", async () => {
    live.body = JSON.stringify(JSON.parse(live.body));
    assert.equal((await post("/api/live")).json.results[0].status, LIVE_STATUS.current);

    live.body = spec(["/pets", "/vets"]);
    const before = fs.readFileSync(file, "utf8");
    const [result] = (await post("/api/live", { id: "pets" })).json.results;
    assert.equal(result.status, LIVE_STATUS.behind);
    assert.equal(result.updated, false);
    assert.equal(result.report.counts.breaking, 1);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(fs.readdirSync(dir), ["pets.json"]);
  });

  test("a pull writes the file, reloads, reports changes and keeps selections", async () => {
    sw.select({ method: "get", route: "/pets", code: "500" });
    live.body = spec(["/pets", "/vets"]);
    const { status, json } = await post("/api/pull", { id: "pets" });
    assert.equal(status, 200);
    const [result] = json.results;
    assert.equal(result.status, LIVE_STATUS.current);
    assert.equal(result.updated, true);
    assert.deepEqual(result.report.removed, ["GET /owners"]);
    assert.deepEqual(result.report.added, ["GET /vets"]);
    assert.equal(fs.readFileSync(file, "utf8"), live.body);
    assert.equal((await fetch(`http://127.0.0.1:${port}/vets`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/pets`)).status, 500);
  });

  test("waits for a spec file that is briefly held open, as Windows requires", async context => {
    const rename = fs.renameSync;
    let attempts = 0;
    context.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (++attempts < 3) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      rename(from, to);
    });
    live.body = spec(["/vets"]);
    const [result] = (await post("/api/pull", { id: "pets" })).json.results;
    assert.equal(result.error, undefined);
    assert.equal(attempts, 3);
    assert.equal(fs.readFileSync(file, "utf8"), live.body);
  });

  test("reports no changes", async () => {
    const [result] = (await post("/api/pull")).json.results;
    assert.deepEqual(result, { id: "pets", status: LIVE_STATUS.current, updated: false });
  });

  test("a failed or unparseable download keeps the file and the mock", async () => {
    const before = fs.readFileSync(file, "utf8");
    for (const answer of [{ status: 500, body: "" }, { status: 200, body: "<html>sign in</html>" }]) {
      live = answer;
      const [result] = (await post("/api/pull", { id: "pets" })).json.results;
      assert.equal(result.status, LIVE_STATUS.failed);
      assert.ok(result.error);
      assert.equal(fs.readFileSync(file, "utf8"), before);
      assert.deepEqual(fs.readdirSync(dir), ["pets.json"]);
      assert.equal((await fetch(`http://127.0.0.1:${port}/owners`)).status, 200);
    }
  });

  test("refuses other origins, cross-site form posts and GET, without fetching", async () => {
    live.body = spec(["/vets"]);
    const before = fs.readFileSync(file, "utf8");
    for (const route of ["/api/pull", "/api/live"]) {
      assert.equal((await post(route, {}, { Origin: "https://evil.example" })).status, 403);
      assert.equal((await post(route, {}, { "Content-Type": "application/x-www-form-urlencoded" })).status, 415);
      assert.equal((await post(route, {}, { "Content-Type": "text/plain" })).status, 415);
      assert.equal((await fetch(`http://127.0.0.1:${port}/swaggerizer${route}`)).status, 404);
    }
    assert.equal(hits.length, 0);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });

  test("never takes a URL from the request", async () => {
    await post("/api/pull", { id: "pets", source: "http://127.0.0.1:1/x", url: "http://127.0.0.1:1/x" });
    assert.equal(hits.length, 1);
    assert.equal((await post("/api/pull", { id: "http://127.0.0.1:1/x" })).status, 400);
    assert.equal((await post("/api/pull", { id: 1 })).status, 400);
  });

  test("hides credentials and query values in the live address and errors", async () => {
    const [summary] = sw.getState().specs;
    assert.match(summary.live!, /openapi\.json\?token=\*\*\*/);
    const [result] = (await post("/api/pull")).json.results;
    assert.equal(result.status, LIVE_STATUS.failed);
    assert.doesNotMatch(JSON.stringify([summary, result]), /secret|abc/);
  });

  test("keeps include filtering, and moves a spec loaded from its URL onto the pulled file", async () => {
    const missing = path.join(dir, "new.json");
    const other = createSwaggerizer({ silent: true });
    await other.loadConfig({
      specs: { pets: { file: missing, source: source.replace("user:secret@", ""), include: ["GET /pets"] } }
    });
    other.setSpecEnabled("pets", false);
    const { results, state } = await other.pullLatest("pets");
    assert.equal(results[0].updated, true);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(missing, "utf8")).paths), ["/pets"]);
    assert.equal(state.specs[0].file, missing);
    assert.equal(state.specs[0].enabled, false);
    assert.deepEqual(state.operations.map(o => o.route), ["/pets"]);
  });

  test("checks and pulls several specs together, keeping each result separate", async () => {
    const config = Object.fromEntries(
      ["one", "two", "three"].map(id => {
        const local = path.join(dir, `${id}.json`);
        fs.writeFileSync(local, spec([`/${id}`]));
        return [id, { file: local, source: `${source.replace("user:secret@", "")}&spec=${id}` }];
      })
    );
    const many = createSwaggerizer({ silent: true });
    await many.loadConfig({ specs: config });
    live.body = spec(["/shared"]);

    const checks = await many.checkLive();
    assert.deepEqual(checks.map(r => r.id), ["one", "two", "three"]);
    assert.ok(checks.every(r => r.status === LIVE_STATUS.behind));

    const [first, second] = await Promise.all([many.pullLatest("one"), many.pullLatest("two")]);
    assert.equal(first.results[0].updated, true, first.results[0].error);
    assert.equal(second.results[0].updated, true, second.results[0].error);

    const revision = (id: string) => many.getState().specs.find(s => s.id === id)!.revision;
    const untouched = revision("one");
    const { results } = await many.pullLatest();
    assert.deepEqual(results.map(r => [r.id, r.updated]), [["one", false], ["two", false], ["three", true]]);
    assert.equal(revision("one"), untouched);
  });
});
