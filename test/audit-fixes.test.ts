import { test } from "node:test";
import assert from "node:assert/strict";
import { renderWrapper } from "../src/generate";
import { pull } from "../src/pull";
import { sampleFromSchema } from "../src/schema";
import { parseRequestBody } from "../src/server";
import { createValidator } from "../src/validate";

const int = { type: "integer" };
const nul = { type: "null" };
const form = "application/x-www-form-urlencoded";

const doc = {
  openapi: "3.1.0",
  components: { schemas: { Id: int, Base: { type: "object", properties: { n: int } } } },
  paths: {
    "/p": {
      get: {
        parameters: Object.entries({
          optional: { anyOf: [int, nul] },
          wrapped: { allOf: [{ $ref: "#/components/schemas/Id" }] },
          either: { oneOf: [int, { type: "boolean" }] },
          list: { anyOf: [{ type: "array", items: int }, nul] },
          text: { anyOf: [{ type: "string" }, int] }
        }).map(([name, schema]) => ({ name, in: "query", schema }))
      },
      post: {
        requestBody: {
          content: {
            [form]: {
              schema: {
                allOf: [{ $ref: "#/components/schemas/Base" }],
                properties: { m: { anyOf: [int, nul] } },
                additionalProperties: int
              }
            }
          }
        }
      }
    }
  }
};

const op = (method: string) => ({ key: `${method}:/p`, method, route: "/p" }) as any;
const validator = createValidator(doc, "composed", "3.1.0");
const get = (query: string) =>
  validator.validateRequest(op("get"), { params: {}, headers: {}, query: new URLSearchParams(query) }).request;
const post = (body: Record<string, string>) =>
  validator.validateRequest(op("post"), { params: {}, headers: {}, query: new URLSearchParams(), body, contentType: form }).request;

test("composed parameter schemas accept valid values", () => {
  assert.deepEqual(get("optional=5&wrapped=5&either=true&list=1&list=2&text=5"), []);
});

test("composed parameter schemas still reject invalid values", () => {
  assert.deepEqual(
    [...new Set(get("optional=x&wrapped=x&either=x&list=x").map(i => i.location.split(".").slice(0, 2).join(".")))],
    ["query.optional", "query.wrapped", "query.either", "query.list"]
  );
});

test("composed form bodies are coerced through allOf, anyOf and additionalProperties", () => {
  assert.deepEqual(post({ n: "1", m: "2", extra: "3" }), []);
  assert.ok(post({ n: "x" }).length > 0);
});

test("form fields named like Object members parse as ordinary fields", () => {
  const body = parseRequestBody(Buffer.from("constructor=a&toString=b&__proto__=c"), form);
  assert.deepEqual(Object.entries(body), [["constructor", "a"], ["toString", "b"], ["__proto__", "c"]]);
});

test("samples follow a component that is an alias of another", () => {
  const components = {
    schemas: {
      Alias: { $ref: "#/components/schemas/Pet" },
      Pet: { type: "object", properties: { id: int } },
      Loop: { $ref: "#/components/schemas/Loop" }
    }
  };
  assert.deepEqual(sampleFromSchema({ $ref: "#/components/schemas/Alias" }, { components }), { id: 1 });
  assert.deepEqual(sampleFromSchema({ $ref: "#/components/schemas/Loop" }, { components }), {});
});

test("a spec title or version cannot break out of the generated doc comment", () => {
  const source = renderWrapper(
    { id: "x", contract: { title: "a */ evil() /*", version: "*/\nevil()", operations: {} } } as any,
    {} as any,
    undefined,
    undefined,
    "swaggerizer/msw"
  );
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^export const manifest.*$/m, "");
  assert.doesNotMatch(code, /evil/);
});

test("pull fails on ids it cannot pull", async () => {
  const result = await pull({ config: { specs: { local: { file: "local.yaml" } } }, only: ["local", "nope"], silent: true });
  assert.deepEqual(result.failed.map(f => f.id), ["local", "nope"]);
});
