import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalogue } from "../src/catalogue";
import { createValidator, formatIssues, matchesIgnore, parseValidationMode, unmatchedIgnore } from "../src/validate";
import type { ValidationInput } from "../src/validate";

const doc = {
  openapi: "3.0.3",
  info: { title: "Things", version: "1.0.0" },
  paths: {
    "/things": {
      get: {
        operationId: "listThings",
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", maximum: 100 } },
          { name: "ids", in: "query", schema: { type: "array", items: { type: "integer" } } },
          { name: "flag", in: "query", schema: { type: "boolean" } },
          { name: "x-tenant", in: "header", required: true, schema: { type: "string" } }
        ],
        responses: { "200": { description: "ok" } }
      },
      post: {
        operationId: "createThing",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/NewThing" } } }
        },
        responses: { "201": { description: "created" } }
      }
    },
    "/things/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
      get: { operationId: "showThing", responses: { "200": { description: "ok" } } }
    },
    "/nodes": {
      post: {
        operationId: "createNode",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } }
        },
        responses: { "201": { description: "created" } }
      }
    },
    "/form": {
      post: {
        operationId: "submitForm",
        requestBody: {
          required: true,
          content: {
            "application/x-www-form-urlencoded": {
              schema: { type: "object", required: ["count"], properties: { count: { type: "integer" } } }
            }
          }
        },
        responses: { "201": { description: "created" } }
      }
    }
  },
  components: {
    schemas: {
      NewThing: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string", nullable: true }, count: { type: "integer" } }
      },
      Node: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#/components/schemas/Node" } } }
      }
    }
  }
};

const operations = buildCatalogue(doc, "things");
const operation = (key: string) => operations.find(op => op.key === key)!;
const validator = createValidator(doc, "things", "3.0.3");

function input(overrides: Partial<ValidationInput> = {}): ValidationInput {
  return {
    params: {},
    query: new URLSearchParams(),
    headers: { "x-tenant": "acme" },
    ...overrides
  };
}

describe("request validation", () => {
  test("accepts a request that fits the spec", () => {
    const summary = validator.validateRequest(
      operation("get:/things"),
      input({ query: new URLSearchParams("limit=10&ids=1&ids=2&flag=true") })
    );
    assert.deepEqual(summary.request, []);
    assert.equal(summary.skipped, undefined);
  });

  test("reports a wrong query type and a maximum violation", () => {
    const type = validator.validateRequest(operation("get:/things"), input({ query: new URLSearchParams("limit=abc") }));
    assert.equal(type.request[0].location, "query.limit");
    assert.equal(type.request[0].keyword, "type");

    const max = validator.validateRequest(operation("get:/things"), input({ query: new URLSearchParams("limit=101") }));
    assert.equal(max.request[0].location, "query.limit");
    assert.equal(max.request[0].keyword, "maximum");
  });

  test("coerces arrays, booleans and numbers on a copy", () => {
    const bad = validator.validateRequest(operation("get:/things"), input({ query: new URLSearchParams("ids=a") }));
    assert.equal(bad.request[0].location, "query.ids.0");
    const badFlag = validator.validateRequest(operation("get:/things"), input({ query: new URLSearchParams("flag=maybe") }));
    assert.equal(badFlag.request[0].location, "query.flag");
  });

  test("reports a missing required header and a non-numeric path parameter", () => {
    const header = validator.validateRequest(operation("get:/things"), input({ headers: {} }));
    assert.equal(header.request[0].location, "header.x-tenant");
    assert.equal(header.request[0].keyword, "required");

    const path = validator.validateRequest(operation("get:/things/{id}"), input({ params: { id: "abc" } }));
    assert.equal(path.request[0].location, "path.id");
    assert.equal(path.request[0].keyword, "type");
  });

  test("validates the body through $refs, including nullable properties", () => {
    const missing = validator.validateRequest(operation("post:/things"), input({ body: { count: 2 } }));
    assert.equal(missing.request[0].location, "body.name");
    assert.equal(missing.request[0].keyword, "required");

    const nullName = validator.validateRequest(operation("post:/things"), input({ body: { name: null } }));
    assert.deepEqual(nullName.request, []);

    const noBody = validator.validateRequest(operation("post:/things"), input());
    assert.equal(noBody.request[0].location, "body");
    assert.equal(noBody.request[0].keyword, "required");
  });

  test("reports an unparseable body as a parse issue", () => {
    const summary = validator.validateRequest(operation("post:/things"), input({ bodyError: "Request body is not valid JSON." }));
    assert.equal(summary.request[0].keyword, "parse");
    assert.equal(summary.request[0].location, "body");
  });

  test("skips a media type it cannot read", () => {
    const summary = validator.validateRequest(
      operation("post:/things"),
      input({ body: "hello", contentType: "text/plain" })
    );
    assert.deepEqual(summary.request, []);
    assert.equal(summary.skipped, "unsupported-media-type");
  });

  test("validates recursive schemas", () => {
    const summary = validator.validateRequest(
      operation("post:/nodes"),
      input({ body: { name: "root", children: [{ name: "leaf", children: [{ children: [] }] }] } })
    );
    assert.equal(summary.request.length, 1);
    assert.equal(summary.request[0].location, "body.children.0.children.0.name");
  });

  test("coerces form fields", () => {
    const form = (body: Record<string, string>) =>
      validator.validateRequest(operation("post:/form"), input({ body, contentType: "application/x-www-form-urlencoded" }));
    assert.deepEqual(form({ count: "3" }).request, []);
    assert.equal(form({ count: "three" }).request[0].location, "body.count");
    assert.equal(form({}).request[0].keyword, "required");
  });

  test("uses the 2020-12 dialect for OpenAPI 3.1", () => {
    const doc31 = {
      openapi: "3.1.0",
      info: { title: "N", version: "1.0.0" },
      paths: {
        "/n": {
          get: {
            operationId: "n",
            parameters: [{ name: "n", in: "query", schema: { type: "number", exclusiveMinimum: 5 } }],
            responses: { "200": { description: "ok" } }
          }
        }
      }
    };
    const op = buildCatalogue(doc31, "n31").find(entry => entry.key === "get:/n")!;
    const v31 = createValidator(doc31, "n31", "3.1.0");
    assert.deepEqual(v31.validateRequest(op, input({ query: new URLSearchParams("n=6") })).request, []);
    assert.equal(v31.validateRequest(op, input({ query: new URLSearchParams("n=5") })).request[0].keyword, "exclusiveMinimum");
  });

  test("knows which operations declare something to check", () => {
    assert.equal(validator.hasRequestSchema(operation("get:/things")), true);
    assert.equal(validator.hasRequestSchema(operation("post:/things")), true);
    assert.equal(validator.hasRequestSchema(operation("get:/things/{id}")), true);
  });

  test("review fixes: parameter styles, overrides, content params and media types", () => {
    const docR: any = {
      openapi: "3.0.3",
      info: { title: "R", version: "1.0.0" },
      paths: {
        "/r": {
          parameters: [{ name: "q", in: "query", required: true, schema: { type: "string" } }],
          get: {
            operationId: "r",
            parameters: [
              { name: "q", in: "query", schema: { type: "integer" } },
              { name: "ids", in: "query", explode: false, schema: { type: "array", items: { type: "integer" } } },
              { name: "pipes", in: "query", style: "pipeDelimited", explode: false, schema: { type: "array", items: { type: "integer" } } },
              { name: "filter", in: "query", required: true, schema: { type: "object", properties: { a: { type: "string" } } } },
              { name: "deep", in: "query", style: "deepObject", required: true, schema: { type: "object" } },
              { name: "j", in: "query", content: { "application/json": { schema: { type: "object", required: ["x"] } } } },
              { name: "t", in: "query", content: { "text/plain": { schema: { type: "integer" } } } }
            ],
            responses: { "200": { description: "ok" } }
          }
        },
        "/upload": {
          post: {
            operationId: "upload",
            requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object" } } } },
            responses: { "200": { description: "ok" } }
          }
        },
        "/any": {
          post: {
            operationId: "any",
            requestBody: { content: { "*/*": { schema: { type: "object", required: ["id"] } } } },
            responses: { "200": { description: "ok" } }
          }
        },
        "/nullable": {
          post: {
            operationId: "nullable",
            requestBody: {
              content: { "application/json": { schema: { allOf: [{ type: "object" }], nullable: true } } }
            },
            responses: { "200": { description: "ok" } }
          }
        }
      }
    };
    const opsR = buildCatalogue(docR, "r");
    const opR = (key: string) => opsR.find(op => op.key === key)!;
    const vR = createValidator(docR, "r", "3.0.3");
    const run = (key: string, extra: Partial<ValidationInput>) => vR.validateRequest(opR(key), { ...input(), ...extra });

    // The operation's optional integer `q` replaces the path item's required string `q`.
    const ok = run("get:/r", { query: new URLSearchParams("ids=1,2&pipes=3|4&deep[a]=1&t=abc") });
    assert.deepEqual(ok.request, []);
    assert.equal(ok.skipped, "object-style");
    assert.equal(run("get:/r", { query: new URLSearchParams("q=x&deep[a]=1") }).request[0].location, "query.q");

    // Non-exploded arrays are split before their items are checked.
    assert.equal(run("get:/r", { query: new URLSearchParams("ids=1,x&deep[a]=1") }).request[0].location, "query.ids.1");

    // A required deepObject with no `deep[...]` key is still missing.
    const noDeep = run("get:/r", { query: new URLSearchParams("") });
    assert.deepEqual(noDeep.request.map(issue => issue.location), ["query.deep"]);

    // JSON `content` parameters are parsed, not split.
    assert.deepEqual(run("get:/r", { query: new URLSearchParams('j={"x":1}&deep[a]=1') }).request, []);
    assert.equal(run("get:/r", { query: new URLSearchParams('j={"y":1}&deep[a]=1') }).request[0].location, "query.j.x");
    assert.equal(run("get:/r", { query: new URLSearchParams("j={nope&deep[a]=1") }).request[0].keyword, "parse");

    // Multipart and text bodies are skipped, even though they are not JSON.
    const multipart = run("post:/upload", {
      bodyError: "Request body is not valid JSON.",
      contentType: "multipart/form-data; boundary=x"
    });
    assert.deepEqual(multipart.request, []);
    assert.equal(multipart.skipped, "unsupported-media-type");
    const text = run("post:/any", { bodyError: "Request body is not valid JSON.", contentType: "text/plain" });
    assert.deepEqual(text.request, []);
    assert.equal(text.skipped, "unsupported-media-type");
    assert.equal(run("post:/any", { body: {}, contentType: "application/json" }).request[0].location, "body.id");

    // Inline `nullable` without `type` compiles, like the same schema under components.
    const nullBody = run("post:/nullable", { body: null, contentType: "application/json" });
    assert.deepEqual(nullBody.request, []);
    assert.equal(nullBody.skipped, undefined);
    assert.equal(run("post:/nullable", { body: "nope", contentType: "application/json" }).request[0].keyword, "type");
  });

  test("formats issues and understands the config surface", () => {
    assert.equal(
      formatIssues([{ location: "query.limit", message: "must be integer" }]),
      "query.limit: must be integer"
    );
    assert.equal(parseValidationMode(" ENFORCE "), "enforce");
    assert.equal(parseValidationMode("yes"), undefined);
    assert.equal(matchesIgnore(["GET /things"], operation("get:/things")), true);
    assert.equal(matchesIgnore(["listThings"], operation("get:/things")), true);
    assert.equal(matchesIgnore(undefined, operation("get:/things")), false);
    assert.deepEqual(unmatchedIgnore(["nope"], operations), ["nope"]);
  });
});

describe("readOnly properties in request bodies (#35)", () => {
  for (const specVersion of ["3.0.3", "3.1.0"]) {
    test(`a required readOnly property is not required in an ${specVersion} request`, () => {
      const doc: any = {
        openapi: specVersion,
        info: { title: "Pets", version: "1.0.0" },
        paths: {
          "/pets": {
            post: {
              operationId: "createPet",
              requestBody: {
                required: true,
                content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } }
              },
              responses: { "201": { description: "created" } }
            }
          }
        },
        components: {
          schemas: {
            Pet: {
              type: "object",
              required: ["id", "name"],
              properties: { id: { type: "integer", readOnly: true }, name: { type: "string" } }
            }
          }
        }
      };
      const op = buildCatalogue(doc, "pets").find(entry => entry.key === "post:/pets")!;
      const validator = createValidator(doc, "pets", specVersion);
      const run = (body: unknown) =>
        validator.validateRequest(op, {
          params: {},
          query: new URLSearchParams(),
          headers: {},
          body,
          contentType: "application/json"
        });

      // `id` is readOnly: the server assigns it, so a valid request omits it.
      assert.deepEqual(run({ name: "Rex" }).request, []);
      // The writeable required property is still enforced.
      assert.deepEqual(run({ id: 1 }).request.map(issue => issue.location), ["body.name"]);
      // A readOnly property that is sent anyway is still checked against its schema.
      assert.equal(run({ id: "nope", name: "Rex" }).request[0].location, "body.id");
    });

    test(`a required $ref to a readOnly component is not required in an ${specVersion} request (#35)`, () => {
      const doc: any = {
        openapi: specVersion,
        info: { title: "Pets", version: "1.0.0" },
        paths: {
          "/pets": {
            post: {
              operationId: "createPet",
              requestBody: {
                required: true,
                content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } }
              },
              responses: { "201": { description: "created" } }
            }
          }
        },
        components: {
          schemas: {
            Pet: {
              type: "object",
              required: ["id", "ownerId", "name"],
              properties: {
                id: { type: "integer", readOnly: true },
                ownerId: { $ref: "#/components/schemas/OwnerId" },
                name: { $ref: "#/components/schemas/Name" }
              }
            },
            // `readOnly` lives on the component the property points at, not on the property itself.
            OwnerId: { $ref: "#/components/schemas/Key" },
            Key: { type: "integer", readOnly: true },
            Name: { type: "string" }
          }
        }
      };
      const op = buildCatalogue(doc, "pets").find(entry => entry.key === "post:/pets")!;
      const validator = createValidator(doc, "pets", specVersion);
      const run = (body: unknown) =>
        validator.validateRequest(op, {
          params: {},
          query: new URLSearchParams(),
          headers: {},
          body,
          contentType: "application/json"
        });

      // Both the inline readOnly property and the chain of $refs to a readOnly component are optional.
      assert.deepEqual(run({ name: "Rex" }).request, []);
      assert.deepEqual(run({ ownerId: 1 }).request.map(issue => issue.location), ["body.name"]);
      // A $ref to a writeable component is still enforced, and the readOnly ones are still typed.
      assert.deepEqual(run({ name: 1 }).request.map(issue => issue.location), ["body.name"]);
      assert.deepEqual(run({ ownerId: "nope", name: "Rex" }).request.map(issue => issue.location), ["body.ownerId"]);
    });
  }
});

describe("OpenAPI object parameter serialisation (#36)", () => {
  const colorSchema = {
    type: "object",
    required: ["R", "G"],
    additionalProperties: false,
    properties: {
      R: { type: "integer", minimum: 0, maximum: 255 },
      G: { type: "integer", minimum: 0, maximum: 255 },
      B: { type: "integer", minimum: 0, maximum: 255 }
    }
  };

  const docObj: any = {
    openapi: "3.0.3",
    info: { title: "Colors", version: "1.0.0" },
    paths: {
      "/path-simple/{color}": {
        get: {
          operationId: "pathSimple",
          parameters: [{ name: "color", in: "path", required: true, schema: colorSchema }],
          responses: { "200": { description: "ok" } }
        }
      },
      "/path-exploded/{color}": {
        get: {
          operationId: "pathExploded",
          parameters: [{ name: "color", in: "path", required: true, style: "simple", explode: true, schema: colorSchema }],
          responses: { "200": { description: "ok" } }
        }
      },
      "/path-label/{color}": {
        get: {
          operationId: "pathLabel",
          parameters: [{ name: "color", in: "path", required: true, style: "label", schema: colorSchema }],
          responses: { "200": { description: "ok" } }
        }
      },
      "/query-and-header": {
        get: {
          operationId: "queryAndHeader",
          parameters: [
            { name: "color", in: "query", style: "form", explode: false, schema: colorSchema },
            { name: "x-color", in: "header", schema: colorSchema },
            { name: "x-color-exp", in: "header", explode: true, schema: colorSchema },
            { name: "c_color", in: "cookie", explode: false, schema: colorSchema }
          ],
          responses: { "200": { description: "ok" } }
        }
      }
    }
  };

  const opsObj = buildCatalogue(docObj, "colors");
  const opObj = (key: string) => opsObj.find(op => op.key === key)!;
  const vObj = createValidator(docObj, "colors", "3.0.3");
  const run = (key: string, extra: Partial<ValidationInput>) =>
    vObj.validateRequest(opObj(key), { params: {}, query: new URLSearchParams(), headers: {}, ...extra });

  test("parses simple/form explode:false as alternating key,value pairs", () => {
    assert.deepEqual(run("get:/path-simple/{color}", { params: { color: "R,100,G,200" } }).request, []);
    assert.deepEqual(run("get:/query-and-header", { query: new URLSearchParams("color=R,100,G,200,B,50") }).request, []);
    assert.deepEqual(run("get:/query-and-header", { headers: { "x-color": "R,100,G,200" } }).request, []);
    assert.deepEqual(run("get:/query-and-header", { headers: { cookie: "c_color=R,100,G,200" } }).request, []);

    const badType = run("get:/path-simple/{color}", { params: { color: "R,abc,G,200" } });
    assert.equal(badType.request[0].location, "path.color.R");
    assert.equal(badType.request[0].keyword, "type");

    const extraProp = run("get:/query-and-header", { query: new URLSearchParams("color=R,100,G,200,A,1") });
    assert.equal(extraProp.request[0].keyword, "additionalProperties");

    const odd = run("get:/path-simple/{color}", { params: { color: "R,100,G" } });
    assert.equal(odd.request[0].location, "path.color");
    assert.equal(odd.request[0].keyword, "parse");
  });

  test("parses simple explode:true as key=value pairs", () => {
    assert.deepEqual(run("get:/path-exploded/{color}", { params: { color: "R=100,G=200" } }).request, []);
    assert.deepEqual(run("get:/query-and-header", { headers: { "x-color-exp": "R=100,G=200,B=255" } }).request, []);

    const badType = run("get:/path-exploded/{color}", { params: { color: "R=nope,G=200" } });
    assert.equal(badType.request[0].location, "path.color.R");
    assert.equal(badType.request[0].keyword, "type");

    const malformed = run("get:/path-exploded/{color}", { params: { color: "R:100,G:200" } });
    assert.equal(malformed.request[0].location, "path.color");
    assert.equal(malformed.request[0].keyword, "parse");
  });

  test("skips unsupported object styles like label instead of mis-parsing them", () => {
    const res = run("get:/path-label/{color}", { params: { color: ".R.100.G.200" } });
    assert.deepEqual(res.request, []);
    assert.equal(res.skipped, "object-style");
  });

  test("treats __proto__ keys safely without prototype pollution", () => {
    const res = run("get:/query-and-header", { query: new URLSearchParams("color=R,100,G,200,__proto__,1") });
    assert.equal(({} as any).polluted, undefined);
    assert.equal(res.request[0].keyword, "additionalProperties");
  });
});

describe("OAS 3.0 boolean exclusiveMinimum/exclusiveMaximum and nullable enum/const (#37)", () => {
  const docBounds: any = {
    openapi: "3.0.3",
    info: { title: "Bounds", version: "1.0.0" },
    paths: {
      "/bounds": {
        get: {
          operationId: "checkBounds",
          parameters: [
            { name: "n", in: "query", schema: { type: "integer", minimum: 0, exclusiveMinimum: true } },
            { name: "max", in: "query", schema: { type: "integer", maximum: 10, exclusiveMaximum: true } },
            { name: "inc", in: "query", schema: { type: "integer", minimum: 5, exclusiveMinimum: false } }
          ],
          responses: { "200": { description: "ok" } }
        },
        post: {
          operationId: "postBounds",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/Payload" } } }
          },
          responses: { "200": { description: "ok" } }
        }
      }
    },
    components: {
      schemas: {
        Payload: {
          type: "object",
          properties: {
            score: { type: "number", minimum: 0, exclusiveMinimum: true, maximum: 1, exclusiveMaximum: true },
            status: { type: "string", enum: ["open", "closed"], nullable: true },
            untypedEnum: { enum: ["x", "y"], nullable: true },
            kind: { type: "string", const: "fixed", nullable: true }
          }
        }
      }
    }
  };

  const ops = buildCatalogue(docBounds, "bounds");
  const op = (key: string) => ops.find(entry => entry.key === key)!;
  const v = createValidator(docBounds, "bounds", "3.0.3");
  const run = (key: string, extra: Partial<ValidationInput>) =>
    v.validateRequest(op(key), { params: {}, query: new URLSearchParams(), headers: {}, ...extra });

  test("compiles and enforces OAS 3.0 boolean exclusiveMinimum/exclusiveMaximum in query params", () => {
    assert.deepEqual(run("get:/bounds", { query: new URLSearchParams("n=1&max=9&inc=5") }).request, []);
    assert.equal(run("get:/bounds", { query: new URLSearchParams("n=1&max=9&inc=5") }).skipped, undefined);

    const atMin = run("get:/bounds", { query: new URLSearchParams("n=0") });
    assert.equal(atMin.request[0].location, "query.n");
    assert.equal(atMin.request[0].keyword, "exclusiveMinimum");

    const badType = run("get:/bounds", { query: new URLSearchParams("n=abc") });
    assert.equal(badType.request[0].location, "query.n");
    assert.equal(badType.request[0].keyword, "type");

    const atMax = run("get:/bounds", { query: new URLSearchParams("max=10") });
    assert.equal(atMax.request[0].location, "query.max");
    assert.equal(atMax.request[0].keyword, "exclusiveMaximum");

    const belowInc = run("get:/bounds", { query: new URLSearchParams("inc=4") });
    assert.equal(belowInc.request[0].location, "query.inc");
    assert.equal(belowInc.request[0].keyword, "minimum");
  });

  test("compiles and enforces boolean exclusive bounds and nullable enum/const inside component $refs", () => {
    const valid = run("post:/bounds", {
      body: { score: 0.5, status: null, untypedEnum: null, kind: null },
      contentType: "application/json"
    });
    assert.deepEqual(valid.request, []);
    assert.equal(valid.skipped, undefined);

    const validNonNull = run("post:/bounds", {
      body: { score: 0.5, status: "open", untypedEnum: "x", kind: "fixed" },
      contentType: "application/json"
    });
    assert.deepEqual(validNonNull.request, []);

    const atBound = run("post:/bounds", { body: { score: 0 }, contentType: "application/json" });
    assert.equal(atBound.request[0].location, "body.score");
    assert.equal(atBound.request[0].keyword, "exclusiveMinimum");

    const badEnum = run("post:/bounds", { body: { status: "other" }, contentType: "application/json" });
    assert.equal(badEnum.request[0].location, "body.status");
    assert.equal(badEnum.request[0].keyword, "enum");

    const badConst = run("post:/bounds", { body: { kind: "wrong" }, contentType: "application/json" });
    assert.equal(badConst.request[0].location, "body.kind");
  });
});
