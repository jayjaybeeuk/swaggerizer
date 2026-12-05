import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildCatalogue } from "../src/catalogue";
import { lookupByOperation, applyOverlays } from "../src/config";
import { generate, moveMocks } from "../src/generate";
import { loadConfig, parseJsonc } from "../src/load-config";
import { normaliseSpecText } from "../src/pull";
import { relativeToBase } from "../src/scenario";
import { decodePointerSegment, resolvePointer, sampleFromSchema } from "../src/schema";
import { createSwaggerizer, parseRequestBody } from "../src/server";
import { looksLikeSpec } from "../src/spec";
import { createValidator } from "../src/validate";

const root = path.join(__dirname, "..");
const exampleSpecs = path.join(root, "example_specs");

describe("small fixes collection", () => {
  test("reports missing required body even when spec declares only non-JSON media types (#38)", () => {
    const doc: any = {
      openapi: "3.0.3",
      info: { title: "Form", version: "1.0.0" },
      paths: {
        "/submit": {
          post: {
            operationId: "submit",
            requestBody: {
              required: true,
              content: {
                "application/x-www-form-urlencoded": {
                  schema: {
                    type: "object",
                    required: ["tags"],
                    properties: { tags: { type: "array", items: { type: "integer" }, minItems: 2 } }
                  }
                }
              }
            },
            responses: { "200": { description: "ok" } }
          }
        },
        "/optional": {
          post: {
            operationId: "optionalSubmit",
            requestBody: {
              required: false,
              content: { "multipart/form-data": { schema: { type: "object" } } }
            },
            responses: { "200": { description: "ok" } }
          }
        }
      }
    };
    const ops = buildCatalogue(doc, "form");
    const submitOp = ops.find(o => o.key === "post:/submit")!;
    const optionalOp = ops.find(o => o.key === "post:/optional")!;
    const validator = createValidator(doc, "form", "3.0.3");

    // Missing required body with no Content-Type reports body/required, not unsupported-media-type.
    const missing = validator.validateRequest(submitOp, { params: {}, query: new URLSearchParams(), headers: {} });
    assert.equal(missing.skipped, undefined);
    assert.equal(missing.request[0].location, "body");
    assert.equal(missing.request[0].keyword, "required");

    // Omitting an optional non-JSON body neither fails nor reports skipped.
    const omitted = validator.validateRequest(optionalOp, { params: {}, query: new URLSearchParams(), headers: {} });
    assert.deepEqual(omitted.request, []);
    assert.equal(omitted.skipped, undefined);

    // Repeated urlencoded form keys coerce as an array.
    const parsed = parseRequestBody(Buffer.from("tags=1&tags=2"), "application/x-www-form-urlencoded");
    assert.deepEqual(parsed, { tags: ["1", "2"] });
    const ok = validator.validateRequest(submitOp, {
      params: {},
      query: new URLSearchParams(),
      headers: {},
      body: parsed,
      contentType: "application/x-www-form-urlencoded"
    });
    assert.deepEqual(ok.request, []);
  });

  test("rejects protocol-relative and backslash redirects, handles malformed openapi id, and scopes CORS credentials", async () => {
    const sw = createSwaggerizer({ silent: true, ui: false });
    await sw.load(path.join(exampleSpecs, "petstore.yaml"));
    const srv = await sw.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      for (const badRedirect of ["//evil.example/x", "/\\evil.example/x"]) {
        const res = await fetch(`${base}/swaggerizer/api/select`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: `method=get&route=%2Fpets&code=500&redirect=${encodeURIComponent(badRedirect)}`,
          redirect: "manual"
        });
        assert.equal(res.status, 200, `unsafe redirect ${badRedirect} must not 303`);
        assert.equal(res.headers.get("location"), null);
      }

      const malformed = await fetch(`${base}/swaggerizer/api/openapi/%ZZ.json`);
      assert.equal(malformed.status, 404);

      const noOrigin = await fetch(`${base}/pets`);
      assert.equal(noOrigin.headers.get("access-control-allow-origin"), "*");
      assert.equal(noOrigin.headers.get("access-control-allow-credentials"), null);

      const withOrigin = await fetch(`${base}/pets`, { headers: { Origin: "http://app.test" } });
      assert.equal(withOrigin.headers.get("access-control-allow-origin"), "http://app.test");
      assert.equal(withOrigin.headers.get("access-control-allow-credentials"), "true");
    } finally {
      await sw.close();
    }
  });

  test("parseJsonc preserves ',}' and ',]' inside strings and loadConfig validates specs shape", async () => {
    const parsed = parseJsonc(`{
      // comment
      "note": "keep ,} and ,]",
      "arr": [1, 2,],
    }`);
    assert.deepEqual(parsed, { note: "keep ,} and ,]", arr: [1, 2] });

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-cfg-val-"));
    try {
      const badArr = path.join(tmp, "arr.json");
      await fs.writeFile(badArr, JSON.stringify({ specs: [] }));
      await assert.rejects(loadConfig(badArr), /`specs` object/);

      const badEntry = path.join(tmp, "entry.json");
      await fs.writeFile(badEntry, JSON.stringify({ specs: { api: null } }));
      await assert.rejects(loadConfig(badEntry), /specs\.api must be an object/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("moveMocks rewrites ./model/... subpath imports and partial generate preserves mode:tags entries in index.ts", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-movemocks-"));
    try {
      const clientDir = path.join(tmp, "client");
      const mocksDir = path.join(tmp, "mocks");
      await fs.mkdir(clientDir, { recursive: true });
      await fs.writeFile(
        path.join(clientDir, "api.msw.ts"),
        `import type { Pet } from './model';\nimport type { Owner } from "./model/owner";\n`
      );
      moveMocks("api", clientDir, mocksDir);
      const moved = await fs.readFile(path.join(mocksDir, "api.msw.ts"), "utf8");
      assert.match(moved, /from '\.\.\/client\/model'/);
      assert.match(moved, /from "\.\.\/client\/model\/owner"/);

      // Partial generate keeps a previously-generated mode:"tags" spec in index.ts.
      const out = path.join(tmp, "gen");
      await generate({
        specs: path.join(exampleSpecs, "petstore.yaml"),
        output: out,
        orval: { mode: "tags" },
        mock: false,
        yes: true,
        silent: true
      });
      await generate({
        specs: path.join(exampleSpecs, "orders.yaml"),
        output: out,
        mock: false,
        yes: true,
        silent: true
      });
      const index = await fs.readFile(path.join(out, "index.ts"), "utf8");
      assert.match(index, /from "\.\/petstore\/swaggerizer"/);
      assert.match(index, /from "\.\/orders\/swaggerizer"/);
      assert.match(index, /export \* as orders from "\.\/orders\/orders"/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("handles UTF-8 BOM in YAML looksLikeSpec and pull normaliseSpecText", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-bom-"));
    try {
      const yamlFile = path.join(tmp, "bom.yaml");
      await fs.writeFile(yamlFile, "\uFEFFopenapi: 3.0.3\ninfo: { title: BOM, version: '1' }\npaths: {}\n");
      assert.equal(await looksLikeSpec(yamlFile), true);
      assert.deepEqual(normaliseSpecText('\uFEFF{"openapi":"3.0.3"}'), {
        text: '{\n  "openapi": "3.0.3"\n}\n',
        ext: "json"
      });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("pointer decoding, resolvePointer, string maxLength, lookupByOperation, and relativeToBase edge cases", () => {
    assert.equal(decodePointerSegment("100%25~1a~0b"), "100%/a~b");
    assert.equal(decodePointerSegment("100%bad~1x"), "100%bad/x");
    assert.equal(resolvePointer({ a: 1 }, "#/toString"), undefined);
    assert.equal(sampleFromSchema({ type: "string", maxLength: 3 }), "str");

    assert.equal(lookupByOperation({}, { operationId: "toString", method: "get", route: "/x" }), undefined);
    const ops = buildCatalogue(
      { openapi: "3.0.3", info: { title: "T", version: "1" }, paths: { "/x": { get: { operationId: "x", responses: { "200": { description: "ok" } } } } } },
      "t"
    );
    const overlaid = applyOverlays(applyOverlays(ops, { x: { custom: { status: 200, body: { v: 1 } } } }), {
      x: { custom: { status: 200, body: { v: 2 } } }
    });
    assert.equal(overlaid[0].responses[0].examples.filter(e => e.name === "custom").length, 1);
    assert.deepEqual(overlaid[0].responses[0].examples[0].value, { v: 2 });

    assert.equal(relativeToBase("/v1/api/pets", ["/v1", "/v1/api"]), "/pets");
  });
});
