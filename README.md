# swaggerizer

Turn an OpenAPI or Swagger spec into a mock API whose responses you can switch while it runs, plus a typed client and MSW mocks for your frontend. It's the OpenAPI sibling of [ramlizer](https://github.com/jayjaybeeuk/ramlizer).

**New here?** Start with [Your first five minutes](#your-first-five-minutes): one small spec, one command, and every feature you'll use day to day — or explore the standalone Vite + React example in [**swaggerizer-demo**](https://github.com/jayjaybeeuk/swaggerizer-demo).

![The admin page: every API from three example specs listed as one row each, with the specs and filters on the left and live requests on the right](docs/images/admin-overview.png)

#### Contents

- [What?](#what) · [Why?](#why)
- [Install](#install) · [Your first five minutes](#your-first-five-minutes) · [Quick start](#quick-start)
- [Scenarios](#scenarios) · [The admin page](#the-admin-page) · [Generated code](#generated-code) · [Config file](#config-file)
- [Contract-change warnings](#contract-change-warnings) · [Request validation](#request-validation)
- Reference: [CLI](#cli) · [Request headers](#request-headers) · [Admin API](#admin-api) · [Programmatic use](#programmatic-use) · [Spec support](#spec-support)
- [Examples](#examples) · [Trying the bundled examples](#trying-the-bundled-examples)

## What?

Swaggerizer takes your OpenAPI 3.x or Swagger 2.0 documents and gives you:

1. **A live mock API with an admin page.** Every response and named example in the spec becomes a scenario you can switch to while the mock is running. You can switch from the admin page, with a GET link, with an HTML form post or with JSON.
2. **Generated code from [orval](https://orval.dev).** You get a typed client, models and [MSW](https://mswjs.io) handlers. Swaggerizer wraps those handlers so they follow the same scenario choices: they serve a named example or a custom response, fall back to orval's faker data, or pass through to the real API.
3. **A debug menu for your app.** It's a small floating panel you mount in the browser to switch the MSW mocks while you click around. It works on its own, or synced with a running admin page.
4. **Contract-change warnings before you regenerate.** Swaggerizer saves a snapshot of the contract next to the generated code. It then tells you about new APIs, deleted APIs and breaking changes before `generate` overwrites anything.

## Why?

Your UI behaves differently depending on what the API returns: an empty list, a validation error, a 500 or a slow response. You need to see every one of those states without changing backend data or restarting a mock server.

You also regenerate client code whenever the backend team updates the spec. Swaggerizer warns you that an endpoint was removed, a field became required or an `operationId` was renamed (which renames your generated function) *before* the change lands in your code.

## Install

You need Node.js 24 or later.

```bash
npm install --save-dev swaggerizer
```

That's enough for the mock server (`serve`), `diff` and `pull`. If you'll use `generate`, also add [MSW](https://mswjs.io) (2.2.0 or later) and [faker](https://fakerjs.dev), because the code it writes imports them:

```bash
npm install --save-dev msw @faker-js/faker
```

`generate --no-mock` skips orval's faker data, so faker isn't needed then. The Swaggerizer wrapper it writes still imports `msw`.

## Your first five minutes

Save this as `specs/pets.yaml`. It's one endpoint with three possible answers: two named examples for `200`, and a `500`.

```yaml
openapi: 3.0.3
info: { title: Pets, version: 1.0.0 }
paths:
  /pets:
    get:
      operationId: listPets
      parameters:
        - { name: limit, in: query, schema: { type: integer, maximum: 100 } }
      responses:
        "200":
          description: The pets
          content:
            application/json:
              examples:
                twoPets: { value: [{ id: 1, name: Rex }, { id: 2, name: Tibbles }] }
                noPets: { value: [] }
        "500":
          description: Server error
          content:
            application/json:
              example: { message: Something went wrong }
```

**1. Start the mock.**

```bash
npx swaggerizer serve --folder ./specs --port 8080
```

```
[swaggerizer] Loaded pets.yaml (3.0.3) – 1 operation(s)
[swaggerizer] Mock API on http://localhost:8080
[swaggerizer] Admin page at http://localhost:8080/swaggerizer/
```

**2. Call it.** The first example in the spec is the default:

```bash
curl http://localhost:8080/pets
# [{"id":1,"name":"Rex"},{"id":2,"name":"Tibbles"}]
```

**3. Switch the response.** Open http://localhost:8080/swaggerizer/ and pick `noPets` under `GET /pets`, or do the same from a script:

```bash
curl 'http://localhost:8080/swaggerizer/api/select?method=get&route=/pets&example=noPets'
curl http://localhost:8080/pets
# []
```

Every client of the mock now gets the empty list, until you switch back or press **Reset all** in the admin page.

**4. Override a single request.** Tests that run in parallel shouldn't change what everyone else sees, so they can send a header instead:

```bash
curl -H 'X-Swaggerizer-Scenario: 500' http://localhost:8080/pets
# {"message":"Something went wrong"}
```

**5. Catch a request the spec forbids.** The spec says `limit` is an integer:

```bash
curl -H 'X-Swaggerizer-Validation: enforce' 'http://localhost:8080/pets?limit=abc'
# {"error":"Request validation failed","operation":"GET /pets","specId":"pets",
#  "issues":[{"location":"query.limit","message":"must be integer","keyword":"type"}]}
```

Start the server with `--validate warn` or `--validate enforce` to check every request this way. See [Request validation](#request-validation).

From here, [Generated code](#generated-code) shows how to get a typed client and MSW mocks that follow the same scenarios, and [Config file](#config-file) is the place for anything you'd otherwise repeat on the command line.

## Quick start

The three commands most projects use:

```bash
# 1. Serve live mocks with an admin page
npx swaggerizer serve --folder ./specs --port 8080
#    → mock API on http://localhost:8080, admin page on http://localhost:8080/swaggerizer/

# 2. Generate a typed client, models and MSW mocks (warns about contract changes first)
npx swaggerizer generate --folder ./specs --output ./src/api

# 3. In CI: fail when the specs drift from the generated code in a breaking way
npx swaggerizer diff --folder ./specs --output ./src/api --fail-on breaking
```

Specs don't have to be files: anywhere a spec is expected you can give a URL, such as a running backend's api-docs endpoint.

```bash
npx swaggerizer serve --folder http://localhost:8081/v3/api-docs
npx swaggerizer generate --folder https://api.example.com/swagger.json -H "Authorization: Bearer $TOKEN" --output ./src/api
```

To see a bigger setup with several specs, a browser demo and contract changes, see [Trying the bundled examples](#trying-the-bundled-examples).

## Scenarios

Each operation (method + route) answers in one of three **modes**:

| Mode | What is served |
| --- | --- |
| `mock` (default) | A response declared in the spec. Pick a status code and a named example. A response without examples gets a body generated from its schema. |
| `custom` | A status, body and content type you type in yourself. Bodies that aren't valid JSON are sent as `text/plain`. |
| `proxy` | The real API. The server forwards to `--proxy` or the spec's `servers` URL; MSW calls `passthrough()`. |

Any mode can add an artificial **delay** in milliseconds.

#### Named examples

OpenAPI 3 `examples` show up as switchable scenarios:

```yaml
responses:
  "400":
    description: Validation failed
    content:
      application/json:
        schema: { $ref: "#/components/schemas/ValidationError" }
        examples:
          missingName:
            value: { errorList: [{ fieldName: name, message: Name is required }] }
          badSpecies:
            value: { errorList: [{ fieldName: species, message: We do not stock dragons }] }
```

A single `example`, a schema-level `example`/`examples`, or a Swagger 2 `examples` entry appears as one scenario called `example`. A response with a body but no example is called `generated`, and one without a body is called `empty`.

#### Switching from anywhere

```bash
# A GET link: paste it in a browser or call it from a test
curl 'http://localhost:8080/swaggerizer/api/select?method=post&route=/pets&code=400&example=badSpecies'

# A plain HTML form post (add redirect=/somewhere to be sent back afterwards)
curl -X POST http://localhost:8080/swaggerizer/api/select -d 'method=get&route=/pets&example=emptyList'

# JSON: one selection or an array, applied all-or-nothing
curl -X POST http://localhost:8080/swaggerizer/api/select -H 'Content-Type: application/json' -d '[
  { "method": "get",  "route": "/pets", "code": "500", "delay": 1500 },
  { "method": "post", "route": "/login", "custom": { "status": 423, "body": { "locked": true } } },
  { "method": "get",  "route": "/pets/{petId}", "mode": "proxy" }
]'
```

`example` can be given without `code`: Swaggerizer finds the response that declares it. With curl, pass `-g` when a GET link contains a templated route such as `route=/pets/{petId}`, or curl treats the braces as a glob. The ramlizer payload (`{ route, method, nextResponseCode, nextExampleName }` posted to `/swaggerizer`) works too.

#### One request at a time

Send `X-Swaggerizer-Scenario` with a request to override the choice for that request only. This is handy for parallel tests:

```
X-Swaggerizer-Scenario: 404            → the 404 response
X-Swaggerizer-Scenario: 400:badSpecies → that example
X-Swaggerizer-Scenario: emptyList      → whichever response declares it
X-Swaggerizer-Scenario: proxy          → the real API
```

## The admin page

Open **http://localhost:8080/swaggerizer/** while `serve` is running:

- **Browse APIs.** Each API is one row with its method and path. Click the row to show or hide its details. Badges such as *switched* stay visible while it is closed.
- **Switch responses.** Every response code and named example appears as a radio button. Use the **Spec response / Custom / Real API** buttons to change mode, and the delay box to add latency.
- **Custom responses.** Edit the status, content type and body. The editor starts from whatever is currently served.
- **Preview & try.** See the payload that will be served and fire a real request at the mock.
- **Copy link / Copy curl.** Copy the GET link or curl command that reproduces the current choice.
- **Contract changes.** A banner lists breaking changes, warnings, new and removed operations whenever the specs differ from the generated code (`--generated`) or changed since they were last loaded.
- **Specs.** Turn whole files on or off. When two enabled specs declare the same route, the first one wins and the other is marked *shadowed*.
- **Reload specs.** Re-read the files from disk, or start with `--watch` to reload automatically.
- **Live status and Pull latest.** Specs with both `source` and `file` in the [config file](#config-file) show a green light when the file is in step with the live spec and a red one when it isn't. See [Pulling from the admin page](#pulling-from-the-admin-page).
- **Live requests.** A log of calls to the mock, including requests answered by MSW in a browser or test (tagged `msw`).

![POST /pets opened in the admin page: the 400 badSpecies response is selected, with its preview and a form to try the request](docs/images/admin-expanded.png)

The admin page and API have no authentication, so only run Swaggerizer on networks you trust.

### Pulling from the admin page

A spec with a `source` shows its live address next to its local path (credentials and query values are hidden). With a `file` as well, the Specs panel also shows:

- **A status light**, checked when the page opens and again when the spec file changes and is reloaded: green is in step, red is out of step, amber means the live spec could not be fetched or read. Formatting-only differences count as in step. Checking writes nothing to your spec file.
- **A ✓ or ⚠ icon.** Click it for the number of contract changes and the details, with breaking ones marked. **Check again** is there too.
- **Pull latest.** Does what `swaggerizer pull <id>` does, with the same headers and `include` / `exclude` filtering, then reloads. Scenario choices are kept for operations that still exist. If the download fails or doesn't parse, the existing file is kept and the mock keeps serving it.

With more than one such spec, **Pull all** pulls them together. Each gets its own result, so one failing download doesn't stop the others.

Pulling updates the spec file only. **Generated code is not updated until you run `swaggerizer generate`.**

This works under `serve` and when [embedded](#embedding-with-a-config-file) with `createSwaggerizerFromConfig` or `loadConfig`. Only the `source` URLs in your config are ever fetched.

### Who can call the admin API

Without extra settings, the admin page and API answer:

- the admin page itself, and tools that send no `Origin` (curl, tests, MSW in Node);
- apps on `localhost`, `*.localhost`, `127.0.0.1` or `[::1]`, on any port;
- links followed from another site, after you press **Apply** on a confirmation page.

The server must also be addressed as `localhost` or by IP address, which stops a hostile domain being pointed at your machine. Anything else gets a `403`. To allow it, repeat `--allow-origin` (or set `allowOrigins` in the config file):

```bash
swaggerizer serve --folder ./specs --allow-origin https://app.example.test --allow-origin devbox
```

The same confirmation page appears for `select` and `reset` links in a browser that reaches the server over plain HTTP at a network address, because the browser doesn't say where the request came from.

Common cases that need the flag: an app opened on a phone or another machine (`--allow-origin http://192.168.1.5:5173`), and a container calling `host.docker.internal`. A form on a `file://` page sends no usable origin and only works with `'*'`.

An origin (`https://app.example.test`) must match exactly. A hostname (`devbox`, a Docker service name, your machine's `.local` name) matches any scheme and port. `'*'` turns the checks off. These checks don't apply to the mock routes, which answer every origin.

## Generated code

```bash
npx swaggerizer generate --folder ./specs --output ./src/api --client fetch
```

For each spec (`petstore.yaml` → `src/api/petstore/`), orval writes:

| File | What it is |
| --- | --- |
| `petstore.ts` | The typed client (`listPets()`, `createPet()`…). `--client` accepts any orval client: `fetch`, `axios`, `react-query`, `swr`, `vue-query`, `angular`… |
| `model/` | TypeScript types for every schema |
| `petstore.msw.ts`, `petstore.faker.ts` | orval's MSW handlers and faker data |

Swaggerizer adds:

| File | What it is |
| --- | --- |
| `swaggerizer.ts` | The manifest (operations, responses, examples) and `createPetstoreMocks()` |
| `swaggerizer.contract.json` | The contract snapshot used for change detection. Commit it. |
| `../index.ts` | `createMocks()` for every spec, and each client as a namespace (`petstore.listPets()`) |

#### Using the mocks

```ts
// browser
import { setupWorker } from "msw/browser";
import { mountDebugMenu } from "swaggerizer/debug-menu";
import { createMocks } from "./api";

const mocks = createMocks();          // choices kept in localStorage
await setupWorker(...mocks.handlers).start();
mountDebugMenu(mocks);                // floating "API mocks" button, or Alt+Shift+S
```

```ts
// tests (vitest / jest / node:test)
import { setupServer } from "msw/node";
import { createMocks } from "./api";

const mocks = createMocks({ storageKey: false });
const server = setupServer(...mocks.handlers);

test("shows an error banner when the pet list fails", async () => {
  await mocks.select({ method: "get", route: "/pets", code: "500" });
  // …render and assert
});
```

This is the debug menu in the bundled browser demo:

![The debug menu open over the browser demo, with a response picker and delay box for each API](docs/images/debug-menu.png)

Pass `server: "http://localhost:8080/swaggerizer"` to `createMocks()` to follow a running admin page instead of local state. Choices made in the admin page apply to your browser mocks, choices made in the debug menu are sent back, and every request MSW answers shows up in the admin page's live log.

When the selected response is `generated`, the request goes to orval's faker handler for that operation, so you get realistic random data. Named examples, error codes and custom responses come from Swaggerizer. Proxy mode lets the request through to the real API.

`swaggerizer serve --state-file .swaggerizer/state.json` saves the choices you make in the admin page. `swaggerizer generate --state-file .swaggerizer/state.json` builds them into the generated mocks as their defaults.

## Config file

For more than a couple of specs, put the settings in `swaggerizer.config.ts` (or `.mts`, `.js`, `.mjs`, `.json`) next to your `package.json`. `serve`, `generate`, `diff` and `pull` pick it up automatically, or pass `--config <file>`. Command-line flags win over the file.

```ts
import { defineConfig } from "swaggerizer/config";
import { rewardsPopulated, rewardsEmpty } from "@acme/data-access/rewards/mock-data";

export default defineConfig({
  port: 3000,
  delay: 2000,                           // default latency for every operation
  fallback: "http://localhost:3001",     // requests no spec declares go here (e.g. a legacy mock server)
  stateFile: ".swaggerizer/state.json",
  client: "axios-functions",             // orval client for every spec
  specs: {
    "online-banking-bff": {
      source: "https://apidocs.example.com/specs/online-banking-bff", // `swaggerizer pull` saves it to `file`
      file: "specs/online-banking-bff.json",
      aliases: { "/bff/v4/": "/v4/" },  // the same API reached under another prefix
      output: "libs/data-access/bff/src/lib/generated",                 // client, models, contract snapshot
      mocksOutput: "libs/data-access/bff/src/lib/mock-service/generated", // MSW, faker and the Swaggerizer wrapper
      orval: { override: { mutator: { path: "tools/api/request.ts", name: "request" } } },
      scenarios: {
        getBusinessRewards: {
          populated: { status: 200, body: rewardsPopulated },
          empty: { status: 200, body: rewardsEmpty, summary: "Nothing earned yet" },
          limitExceeded: { status: 422, body: { code: "ACCOUNT_LIMIT_EXCEEDED" } }
        }
      },
      handlers: {
        searchTransactions: ({ body, json }) => (body?.cursor ? json(page2) : json(page1)),
        createExpense: ({ params, body, store, json }) => {
          store.set(params.businessId, [...((store.get(params.businessId) as unknown[]) ?? []), body]);
          return json(body, 201);
        }
      }
    }
  }
});
```

Imports in the config file are resolved with the `paths` from `tsconfig.base.json` or `tsconfig.json`, so monorepo aliases work. Set `tsconfig` in the config to use a different file.

Relative paths in the config are relative to the config file, not the folder you run `swaggerizer` from: `file`, `output`, `mocksOutput`, `stateFile`, a `runtimeImport` that starts with `./` or `../` (a package name such as `swaggerizer/msw` is left alone), and the module paths in a spec's `orval.override` — `mutator`, `transformer`, `formData`, `formUrlEncoded`, `paramsSerializer`, `paramsFilter`, `query.queryKey` / `queryOptions` / `mutationOptions`, `zod.params`, `zod.preprocess.*` and `fetch.jsonReviver`, both directly under `override` and inside each `override.operations` / `override.tags` entry. As in orval, a bare module path such as `tools/api/request.ts` counts as a file only when it exists next to the config; otherwise it is kept as a package or tsconfig alias. Any other path-valued orval option (for example `schemas`, `operationSchemas` or `mock.path`) is passed to orval unchanged and resolved from the working directory, so give those as absolute paths. Command-line flags such as `--runtime-import` stay relative to the working directory.

#### Scenario overlays

Many specs, such as those generated by springdoc, carry no examples at all. `scenarios` adds named scenarios to an operation from code, so fixtures you already keep for tests become switchable responses in the admin page, the debug menu and the generated MSW mocks. Keys are `operationId`s or `"GET /route"`.

- The first overlay for a success code becomes the operation's default response.
- A status the spec doesn't declare (the `422` above) is added as a new response.
- The body generated from the schema stays available as `generated`.
- Keys that match no operation are reported as warnings on the spec.

#### Custom handlers

`handlers` cover behaviour a fixed response can't: paging on a cursor, data that depends on a path parameter, or a journey where a POST is visible in the next GET. A handler receives `{ operation, method, path, params, query, headers, body, store }`. It returns `json(body, status?)` or `empty(status?)`, or `undefined` to fall back to the normal response.

- `store` is a `Map` shared by every handler. **Reset all** clears it.
- Handlers only run while the operation serves its default scenario. Once you switch it in the admin page, the debug menu or with the `X-Swaggerizer-Scenario` header, the switch wins.
- To use the same handlers in the browser or in tests, pass them to the MSW runtime: `createMocks({ handlers: config.specs["online-banking-bff"].handlers })`.

#### Aliases

When a gateway exposes an API under more than one prefix, list each extra prefix with its canonical spelling. Requests to either prefix reach the same operation, in the mock server and in the generated MSW handlers.

#### Mocking part of a spec

`include` and `exclude` limit a spec to the operations you are working on. Each entry is an `operationId` or `"METHOD /route"`:

```ts
specs: {
  orders: {
    file: "specs/orders.yaml",
    include: ["listOrders", "GET /orders/{orderId}"], // only these…
    exclude: ["cancelOrder"]                             // …minus these
  }
}
```

- `serve`, `generate` and `diff` behave as if the spec declared nothing else. Components that only the other operations used are dropped, so no models are generated for them.
- Requests for the other operations go to `fallback`, or to `next()` when the server is mounted in your app. The generated MSW handlers let them through to the real API.
- `pull` saves the trimmed document (bundled, so external `$ref`s are inlined) and records what it left out under `x-swaggerizer-removed`. After widening `include`, pull again.
- Entries that match no operation are reported as warnings.
- Narrowing a spec you have already generated from is reported as removed operations, which is a breaking change: accept it once with `generate --yes`.

#### Operations that start as "Real API"

While you move off another mock or a real backend, some operations can keep being answered by it until someone switches them:

```ts
specs: {
  orders: {
    file: "specs/orders.yaml",
    proxy: false, // no upstream: hand these requests back to the host app
    defaults: {
      listOrders: { mode: "proxy" },
      "POST /orders": { mode: "proxy" }
    }
  }
}
```

The admin page and debug menu show these as **Real API** on start and after a reset. Switch one to a spec response and the mock answers it, including with its custom handler if it has one. The generated MSW handlers follow the same defaults (regenerate after changing them).

A "Real API" request goes to the spec's `proxy`, else `--proxy`, else the first absolute `servers` URL in the spec. With none of those, a server mounted in your app calls `next()`; on its own port it answers `502`. `proxy: false` means no upstream, whatever `--proxy` or `servers` say. Requests handed to `next()` are not read or validated, so their body reaches your app intact.

#### Hosted specs

A spec can live at a URL instead of in a file: give `source` and leave out `file` (or pass the URL to `--folder`). Swaggerizer fetches it on every start, reload and `generate`. JSON or YAML both work, including from extension-less paths such as springdoc's `/v3/api-docs`, and so do `localhost` and internal hosts. Relative `$ref`s on the same host are fetched with the same headers.

```ts
specs: {
  orders: {
    source: "http://localhost:8081/v3/api-docs",
    headers: { Authorization: `Bearer ${process.env.API_DOCS_TOKEN}` } // or top-level `headers` for every spec
  }
}
```

- On the command line, `-H 'Name: value'` adds a header to every spec URL (`serve`, `generate`, `diff` and `pull`). When the same header is set in more than one place, `-H` wins over a spec's own `headers`, which win over the top-level `headers`. Header names are case-insensitive, so `-H 'authorization: …'` replaces a configured `Authorization`.
- `generate` hands orval the copy Swaggerizer fetched, so orval never downloads the spec itself.
- For safety, a `$ref` that points to a *different* host on your network (`localhost`, private addresses) is still refused. Bundle such specs first, or pull them into a file.
- Keep tokens in environment variables, not in the config file.

To review spec changes in pull requests, commit a copy instead: set both `source` and `file`, and run `swaggerizer pull`.

#### Pulling specs

`swaggerizer pull` downloads every spec that has a `source`, saves it to `file` (JSON is re-indented so diffs stay readable), and prints what changed in the contract. If the downloaded document doesn't parse, the existing file is kept. Pass spec ids to pull only some, and `--header 'Authorization: Bearer …'` (or the config's `headers`) for a private catalogue. A spec with a `source` but no local `file` is loaded straight from the URL.

## Contract-change warnings

`generate` compares every spec with the `swaggerizer.contract.json` saved last time and prints a report first:

```
Petstore (1.0.0 → 1.1.0)
  9 breaking, 4 warning(s), 10 info · 2 new, 1 removed, 3 changed operation(s)
  ✖ BREAKING DELETE /pets/{petId} — Operation removed
  ✖ BREAKING GET /pets — Required parameter added [query parameter 'ownerId']
  ✖ BREAKING GET /pets/{petId} — operationId changed from 'showPetById' to 'getPet' — generated function names will change
  ✖ BREAKING POST /pets — Required property 'ownerId' added [request body.ownerId]
  ✖ BREAKING GET /pets — Type changed from integer to string [response 500 body.code]
  ▲ WARNING  GET /pets — Enum value(s) added: "rabbit" [response 200 body[].species]
  ● info     GET /owners — New operation
```

If any change reaches `--fail-on` (default `breaking`), `generate` asks before writing anything. Pass `--yes` to accept the changes. In a non-interactive shell it stops with exit code 1. `swaggerizer diff` prints the same report without writing anything, and `--json` gives machine-readable output.

If orval fails for a spec (a bad `orval` override, an invalid spec…), `generate` keeps going with the other specs but leaves that spec's `swaggerizer.contract.json`, its wrapper and `index.ts` as they were, so the next `diff` still shows the change. It ends with exit code 1 and names the specs that failed.

What is checked, judged from the point of view of code using the generated client:

| Change | Severity |
| --- | --- |
| Operation removed, spec file removed | breaking |
| `operationId` renamed (generated function renamed) | breaking |
| Required parameter or request property added; optional one became required | breaking |
| Response property removed, became optional or became nullable | breaking |
| Type changed; enum value removed from a request; success response or content type removed | breaking |
| Response enum value added (exhaustive `switch` statements); success response added; format changed; operation deprecated; error response removed | warning |
| New operation; optional parameter or property added; error response added | info |

Renaming a path parameter (`/pets/{id}` → `/pets/{petId}`) isn't reported, because the generated call doesn't change.

"Spec file removed" is only reported when the whole set of specs is checked: a folder, or the specs in the config. If you pass individual spec files or URLs (`--folder specs/petstore.yaml`), `diff` and `generate` work on just those and leave the other specs' snapshots and `index.ts` entries alone.

## Request validation

`serve --validate enforce` checks every matched request against the spec and answers `400` when it does not fit, so the mock cannot prove an integration the real API will reject:

```bash
npx swaggerizer serve --folder ./specs --validate enforce
```

| Mode | What happens |
| --- | --- |
| `off` (default) | requests are not inspected |
| `warn` | problems appear in the admin page's Live requests (`⚠ n`) and the request is answered normally |
| `enforce` | problems answer `400` with the issues; the request is not proxied and custom handlers do not run |

Checks cover path, query, header and cookie parameters and JSON or `x-www-form-urlencoded` request bodies. A media type the tool cannot parse is reported as skipped rather than failed. Set the mode per spec with `validate`, exempt individual operations with `validateIgnore`, or override it for one request with `X-Swaggerizer-Validation: off | warn | enforce`:

```ts
export default defineConfig({
  validate: "warn",
  specs: {
    orders: { validate: "enforce", validateIgnore: ["POST /legacy/import"] }
  }
});
```

Under `enforce`, a rejected request gets this body, with up to 20 issues:

```json
{
  "error": "Request validation failed",
  "operation": "GET /pets",
  "specId": "pets",
  "issues": [{ "location": "query.limit", "message": "must be integer", "keyword": "type" }]
}
```

The mode is chosen in this order, and the first match wins:

1. The `X-Swaggerizer-Validation` header on the request.
2. `validateIgnore` for the spec, which means `off`.
3. `validate` for the spec.
4. The top-level `validate`, or `--validate`.
5. `off`.

`GET /swaggerizer/api/validation` reports the active mode and which operations declare something to check. Responses are not validated: the mock serves bodies taken from the spec itself.

The [design notes](https://github.com/jayjaybeeuk/swaggerizer/blob/main/docs/request-validation.md) cover how parameters are decoded and coerced, and which cases are skipped rather than failed.

## CLI

```
swaggerizer serve     [--config <file>] [--folder <files|dirs|urls…>] [-H 'Name: value'] [--port 8080] [--host] [--endpoint swaggerizer]
                      [--allow-origin <origin|host>…]
                      [--no-ui] [--proxy <url>] [--delay <ms>] [--fallback <url>] [--state-file <file>]
                      [--generated <dir>] [--watch] [--validate off|warn|enforce] [--silent]
swaggerizer generate  [--config <file>] [--folder …] [-H 'Name: value'] [--output src/api] [--client fetch] [--base-url <url>]
                      [--no-mock] [--state-file <file>] [--fail-on breaking|warning|any|none] [--yes]
                      [--runtime-import swaggerizer/msw] [--verbose]
swaggerizer diff      [--config <file>] [--folder …] [-H 'Name: value'] [--output src/api] [--fail-on …] [--json] [--verbose]
swaggerizer pull      [ids…] [--config <file>] [-H 'Name: value'] [--verbose]
```

`serve` is the default command, so `swaggerizer --folder ./specs` works like `ramlizer --folder`. A folder is scanned for `.yaml`, `.yml` and `.json` files that contain an `openapi` or `swagger` key. `--folder` also accepts URLs (see [Hosted specs](#hosted-specs)), and it's optional when a config file declares the specs.

Each spec's id is its file name without extensions (`users.swagger.json` → `users`; for a URL, the last path segment, so springdoc's `/v3/api-docs` → `api-docs`). The id names the spec's output folder and generated code. With `generate` and `diff`, a `--folder` file whose id matches a spec in the config file replaces that spec's file but keeps the rest of its settings, so `swaggerizer diff --folder next/pets.yaml` checks a candidate `pets` spec against the snapshot in that spec's `output`. If two `--folder` files would have the same id (`a/pets.yaml` and `b/pets.yaml`, or two `/v3/api-docs` URLs), the command stops with an error. Give them different ids in the config file instead.

## Request headers

Headers you can send to the mock with any request, and the headers it sends back:

| Header | Direction | Values | Effect |
| --- | --- | --- | --- |
| `X-Swaggerizer-Scenario` | request | `404`, `400:badSpecies`, `emptyList`, `proxy` | Serve this response for this request only (see [One request at a time](#one-request-at-a-time)) |
| `X-Swaggerizer-Validation` | request | `off`, `warn`, `enforce` | Validation mode for this request only. Unknown values are ignored |
| `X-Swaggerizer-Scenario` | response | `200:twoPets` | The code and example that were served |
| `X-Swaggerizer-Validation` | response | `warning`, `failed` | The request didn't fit the spec, or wasn't fully checked (`warning`), or was rejected (`failed`) |
| `X-Swaggerizer-Proxied` | response | upstream URL | The response came from the real API |

None of these request headers are forwarded to the real API in proxy mode. Browsers can read the response headers, because they are listed in `Access-Control-Expose-Headers`.

## Admin API

All routes live under `/swaggerizer` (change the path with `--endpoint`).

| Method | Path | Body / query | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/state` | – | Specs, operations with every response and example, current choices and contract changes |
| `GET` `POST` | `/api/select` | `method`, `route`, `code?`, `example?`, `mode?`, `delay?`, `custom?` (or flat `status`/`body`/`contentType`). The body can be JSON, an array or a form | Switch one or more operations. Unknown codes or examples return `400` |
| `GET` `POST` | `/api/reset` | `{}` or `{ method, route }` | Restore defaults |
| `POST` | `/api/spec` | `{ id, enabled }` | Turn a spec on or off |
| `POST` | `/api/reload` | – | Re-read specs from disk |
| `POST` | `/api/live` | `{}` or `{ id }` | Compare spec files with their `source` without writing them. JSON only |
| `POST` | `/api/pull` | `{}` or `{ id }` | Pull the configured `source` into `file` and reload. Returns a result per spec and the new state. JSON only |
| `GET` | `/api/changes` | – | Contract-change reports |
| `GET` | `/api/log?since=<id>` | – | Requests received after `id` |
| `POST` | `/api/log` | entry or array | Lets MSW report requests it answered |
| `GET` | `/api/validation` | – | Validation mode, per-spec overrides, and which operations declare parameters or a body |
| `GET` | `/api/openapi/<id>.json` | – | The spec as OpenAPI 3 JSON (Swagger 2 is converted), e.g. as an orval input |
| `POST` | `/swaggerizer` | ramlizer body | ramlizer-compatible switch |

## Programmatic use

```ts
import { createSwaggerizer, generate, checkChanges, formatReport } from "swaggerizer";

const sw = createSwaggerizer({ stateFile: ".swaggerizer/state.json", validate: "enforce" });
await sw.load("./specs");
sw.select({ method: "get", route: "/pets", code: "500" });

// Either run it on its own port…
await sw.listen(8080);
// …or mount it in an existing Express / Connect app (`app`) instead.
app.use(sw.handler);

const { reports } = await checkChanges("./specs", "./src/api");
reports.forEach(r => console.log(formatReport(r)));
```

### Embedding with a config file

`createSwaggerizerFromConfig(file?, overrides?)` sets up what `swaggerizer serve` would, without listening: the specs and their settings, and the top-level `headers`, `endpoint`, `allowOrigins`, `delay`, `fallback`, `validate`, `stateFile` and `output` (to warn about drift from the generated code). `file` defaults to the `swaggerizer.config.*` in the working directory, and `overrides` are `createSwaggerizer` options that win over the file.

```ts
import { createSwaggerizerFromConfig } from "swaggerizer";

const sw = await createSwaggerizerFromConfig("swaggerizer.config.ts", { cors: false });
app.use(sw.handler);                // before any body parser
app.use(express.json());
```

- Mount the handler **before a body parser**. It reads the request stream itself for validation, custom handlers, the admin API and proxying, and a parser that ran first leaves nothing to read.
- Pass `cors: false` when your app already sets CORS headers. Otherwise Swaggerizer adds its own permissive ones to every request that goes through it, and answers preflight requests.
- `port` and `host` are not applied: pass them to `sw.listen` if you want it on its own port.
- Call `sw.close()` on shutdown if you passed `watch: true` or called `listen`.

## Spec support

- OpenAPI 3.0 and 3.1, and Swagger 2.0 (converted with swagger2openapi).
- Spec files or spec URLs (JSON or YAML), with `localhost`/internal hosts and auth headers.
- Internal and external `$ref`s, including recursive schemas.
- `allOf`, `oneOf` and `anyOf`, nullable types (3.0 `nullable` and 3.1 type arrays), enums, `const`, formats, and `default` / `2XX` responses.
- Requests are matched with or without the base path from `servers` and through any configured aliases. Static routes beat templated ones (`/users/me` before `/users/{id}`).
- Wildcard media types such as springdoc's `*/*` are served as `application/json`.

## Examples

### Full Vite + React demo ([swaggerizer-demo](https://github.com/jayjaybeeuk/swaggerizer-demo))

See [**jayjaybeeuk/swaggerizer-demo**](https://github.com/jayjaybeeuk/swaggerizer-demo) for a complete, ready-to-run Vite + React + TypeScript project that consumes `swaggerizer` from npm:

- **Separate offline API (`api/`) and frontend (`web/`):** keeps the OpenAPI spec, Swaggerizer config, and mock server cleanly separated from the web app.
- **Online, offline localhost, and in-browser MSW modes:** switch between a live online API, the local Swaggerizer mock server (`http://localhost:8080` + Admin UI), and 100% offline browser MSW mocks with the floating Debug Menu (`Alt+Shift+S`).
- **Contract-change detection:** includes a candidate spec to try `swaggerizer diff` before regenerating.

### Trying the bundled examples

The repository has example specs, generated code and a browser demo. They aren't part of the npm package, so clone the repository to run them:

```bash
git clone https://github.com/jayjaybeeuk/swaggerizer.git
cd swaggerizer
npm install && npm run build
npm run example            # serve ./example_specs, compared against ./example_generated
npm run example:diff       # what would change if ./example_specs_next were adopted
npm run example:browser    # orval client + MSW + debug menu demo on http://localhost:5173
```
