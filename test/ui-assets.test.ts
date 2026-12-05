import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createUiAssetServer, resolveUiDir } from "../src/ui-assets";

function mockResponse() {
  const headers = new Map<string, string | number>();
  let body: Buffer | string | undefined;
  return {
    statusCode: 0,
    headers,
    get body() {
      return body;
    },
    setHeader(name: string, value: string | number) {
      headers.set(name.toLowerCase(), value);
    },
    end(chunk?: Buffer | string) {
      body = chunk;
    }
  };
}

describe("ui-assets", () => {
  test("resolveUiDir locates the admin UI directory", () => {
    const dir = resolveUiDir();
    assert.ok(dir, "resolveUiDir should find src/ui or dist/ui");
  });

  test("serves index.html with escaped base path, CSP, and caching, plus app.js and app.css", () => {
    const server = createUiAssetServer('/custom&"<>base');
    assert.equal(server.available, true);

    const htmlRes = mockResponse();
    server.serve("index.html", htmlRes);
    assert.equal(htmlRes.statusCode, 200);
    assert.equal(htmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(String(htmlRes.headers.get("content-security-policy")), /default-src 'self'/);
    const html = Buffer.isBuffer(htmlRes.body) ? htmlRes.body.toString("utf8") : String(htmlRes.body);
    assert.match(html, /\/custom&amp;&quot;&lt;&gt;base/);

    // Second request uses the in-memory cache.
    const cachedRes = mockResponse();
    server.serve("index.html", cachedRes);
    assert.equal(cachedRes.statusCode, 200);
    assert.deepEqual(cachedRes.body, htmlRes.body);

    const jsRes = mockResponse();
    server.serve("app.js", jsRes);
    assert.equal(jsRes.statusCode, 200);
    assert.equal(jsRes.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(jsRes.headers.get("content-security-policy"), undefined);

    const cssRes = mockResponse();
    server.serve("app.css", cssRes);
    assert.equal(cssRes.statusCode, 200);
    assert.equal(cssRes.headers.get("content-type"), "text/css; charset=utf-8");
  });

  test("handles root basePath '/' and escapes single quotes", () => {
    const rootServer = createUiAssetServer("/");
    const rootRes = mockResponse();
    rootServer.serve("index.html", rootRes);
    const rootHtml = Buffer.isBuffer(rootRes.body) ? rootRes.body.toString("utf8") : String(rootRes.body);
    assert.match(rootHtml, /href="\/app\.css"/);

    const quoteServer = createUiAssetServer("/o'brien");
    const quoteRes = mockResponse();
    quoteServer.serve("index.html", quoteRes);
    const quoteHtml = Buffer.isBuffer(quoteRes.body) ? quoteRes.body.toString("utf8") : String(quoteRes.body);
    assert.match(quoteHtml, /\/o&#39;brien/);
  });

  test("returns 404 when uiDir is null or an asset file is missing", async () => {
    const missingDir = createUiAssetServer("/swaggerizer", null);
    assert.equal(missingDir.available, false);
    const res1 = mockResponse();
    missingDir.serve("index.html", res1);
    assert.equal(res1.statusCode, 404);
    assert.match(String(res1.body), /assets were not found/);

    const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-empty-ui-"));
    try {
      const server = createUiAssetServer("/swaggerizer", emptyDir);
      const res2 = mockResponse();
      server.serve("app.js", res2);
      assert.equal(res2.statusCode, 404);
    } finally {
      await fs.rm(emptyDir, { recursive: true, force: true });
    }
  });
});
