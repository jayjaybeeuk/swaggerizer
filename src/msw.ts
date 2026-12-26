/*
 * swaggerizer/msw — runtime for the MSW handlers Swaggerizer generates on top of orval.
 *
 * Every operation gets an MSW handler that answers with the scenario chosen for it: a named
 * example, a custom response, or `passthrough()` to the real API. When a "generated" response is
 * selected the request falls through to orval's faker-based handler. Choices come from:
 *   - a running Swaggerizer server (`server` option) — the admin page drives your browser mocks;
 *   - otherwise local state, persisted in localStorage and editable with the debug menu or API.
 *
 * Works with `setupWorker` (msw/browser) and `setupServer` (msw/node).
 */
import { bypass, delay as mswDelay, getResponse, http, HttpResponse, passthrough } from "msw";
import type { RequestHandler } from "msw";
import {
  applyAliases,
  applySelection,
  buildOperationStates,
  defaultModeOf,
  encodeBody,
  encodeHeaderValue,
  operationKey,
  parseScenarioHeader,
  matchOperation,
  resolveResponse,
  routeSpecificity,
  isMoreSpecific,
  scenarioFromState,
  SCENARIO_HEADER,
  servesDefaultResponse,
  toMswPath
} from "./scenario";
import {
  createHandlerContext,
  decodeSegment,
  isHandlerResult,
  lookupByOperation,
  type CustomHandlers,
  type HandlerResult
} from "./config";
import {
  GENERATED,
  type OperationState,
  type Scenario,
  type ScenarioMode,
  type ScenarioMap,
  type ScenarioSelection,
  type SwaggerizerManifest,
  type SwaggerizerState
} from "./types";

export * from "./types";
export { operationKey, variantsOf, SCENARIO_HEADER } from "./scenario";

export interface SwaggerizerMswOptions {
  manifests?: SwaggerizerManifest[];
  /** Handlers tried after Swaggerizer's — normally orval's generated `get<Api>Mock()` handlers. */
  fallbackHandlers?: RequestHandler[];
  /** Origin (and optional path) the API is called on, e.g. "https://api.example.com". Default: any origin. */
  baseUrl?: string;
  /** A running Swaggerizer admin endpoint, e.g. "http://localhost:8080/swaggerizer". */
  server?: string;
  /** How long a fetched server state is reused, in ms (default 1000). */
  syncInterval?: number;
  /** Report answered requests to the server's live request log (default true when `server` is set). */
  reportRequests?: boolean;
  /** localStorage key for local choices (browser only). Default "swaggerizer:scenarios"; false disables. */
  storageKey?: string | false;
  /** Initial choices, merged over any saved in the manifests. */
  scenarios?: ScenarioMap;
  /** Custom behaviour per operation (keyed by operationId or "GET /route"), as in swaggerizer.config.ts. */
  handlers?: CustomHandlers;
  /** Default latency for every operation, in ms. */
  delay?: number;
}

export interface SwaggerizerMocks {
  /** Pass these to `setupWorker(...)` / `setupServer(...)`. */
  handlers: RequestHandler[];
  manifests: SwaggerizerManifest[];
  /** Current state of every operation. */
  operations: () => OperationState[];
  /** Switch one or more operations. In server mode the change is sent to the server too. */
  select: (selection: ScenarioSelection | ScenarioSelection[]) => Promise<OperationState[]>;
  /** Restore defaults for every operation, or one method + route. */
  reset: (filter?: { method?: string; route?: string }) => Promise<void>;
  scenarios: () => ScenarioMap;
  /** Called after every change (local or pulled from the server). Returns an unsubscribe function. */
  subscribe: (listener: () => void) => () => void;
  /** Pull the latest choices from the server now. */
  sync: () => Promise<void>;
  readonly server?: string;
}

function hasStorage(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage !== null;
  } catch {
    return false;
  }
}

function loadStored(key: string | false): ScenarioMap {
  if (!key || !hasStorage()) return {};
  try {
    return JSON.parse(localStorage.getItem(key) || "{}") || {};
  } catch {
    return {};
  }
}

function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + path;
}

/** JSON with object keys sorted, so two equal choices compare equal whatever their key order. */
function stable(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

/** A choice without its no-op fields, so it can be compared with a default baked in by `generate`. */
function normaliseScenario(value: Scenario | undefined, defaultDelay = 0, defaultMode: ScenarioMode = "mock"): Scenario {
  const out: Scenario = { ...(value || {}) };
  if (out.mode === defaultMode) delete out.mode;
  if (out.delay === undefined || (out.delay === 0 && defaultDelay === 0)) delete out.delay;
  return out;
}

function sameScenario(a: Scenario | undefined, b: Scenario | undefined, defaultDelay = 0, defaultMode?: ScenarioMode): boolean {
  return stable(normaliseScenario(a, defaultDelay, defaultMode)) === stable(normaliseScenario(b, defaultDelay, defaultMode));
}

export function createSwaggerizerMocks(options: SwaggerizerMswOptions = {}): SwaggerizerMocks {
  const manifests = options.manifests ?? [];
  const fallbackHandlers = options.fallbackHandlers ?? [];
  const server = options.server?.replace(/\/+$/, "");
  const storageKey = options.storageKey === undefined ? "swaggerizer:scenarios" : options.storageKey;
  const syncInterval = options.syncInterval ?? 1000;
  const report = options.reportRequests ?? Boolean(server);
  const base = (options.baseUrl ?? "*").replace(/\/+$/, "");
  const defaultDelay = Math.max(0, Number(options.delay) || 0);

  const defaultModes = new Map<string, ScenarioMode>();
  for (const m of manifests) {
    for (const op of m.operations) if (!defaultModes.has(op.key)) defaultModes.set(op.key, defaultModeOf(op));
  }
  const defaults: ScenarioMap = {};
  for (const m of manifests) Object.assign(defaults, m.scenarios || {});
  let scenarios: ScenarioMap = { ...defaults, ...(options.scenarios || {}), ...(server ? {} : loadStored(storageKey)) };

  const planner = manifests.map(m => ({ id: m.specId, enabled: true, operations: m.operations }));
  const listeners = new Set<() => void>();
  let lastSync = 0;
  let syncing: Promise<void> | null = null;
  let remoteStates: OperationState[] | null = null;
  let warnedUnreachable = false;

  const notify = () => listeners.forEach(fn => {
    try {
      fn();
    } catch {
      // listeners must not break request handling
    }
  });

  /** Only the user's own choices: a default baked in by `generate --state-file` is not a choice. */
  function overrides(): ScenarioMap {
    const out: ScenarioMap = {};
    for (const [key, value] of Object.entries(scenarios)) {
      if (!sameScenario(value, defaults[key], defaultDelay, defaultModes.get(key))) out[key] = value;
    }
    return out;
  }

  const persist = () => {
    if (server || !storageKey || !hasStorage()) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(overrides()));
    } catch {
      // storage full or blocked: choices stay in memory
    }
  };

  function operations(): OperationState[] {
    const local = buildOperationStates(planner, scenarios, { defaultDelay: options.delay });
    if (!remoteStates) return local;
    const byKey = new Map(remoteStates.filter(s => s.active).map(s => [s.key, s]));
    return local.map(op => {
      const remote = byKey.get(op.key);
      return remote ? { ...op, ...pickScenario(remote), active: op.active } : op;
    });
  }

  function pickScenario(s: OperationState) {
    return {
      mode: s.mode,
      selectedCode: s.selectedCode,
      selectedExample: s.selectedExample,
      delay: s.delay,
      custom: s.custom,
      modified: s.modified
    };
  }

  async function serverFetch(path: string, init?: RequestInit): Promise<any> {
    const response = await fetch(bypass(joinUrl(server!, path), init));
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(json?.error || `Swaggerizer server answered ${response.status}`);
    return json;
  }

  async function sync(): Promise<void> {
    if (!server) return;
    if (!syncing) {
      syncing = serverFetch("/api/state")
        .then((state: SwaggerizerState) => {
          const before = JSON.stringify(remoteStates);
          remoteStates = state.operations;
          lastSync = Date.now();
          if (JSON.stringify(remoteStates) !== before) notify();
        })
        .catch(err => {
          // Server unreachable: keep serving the last known (or local default) choices.
          lastSync = Date.now();
          if (!warnedUnreachable) {
            warnedUnreachable = true;
            // A browser cannot read a refusal, so name that cause too.
            console.warn(`[swaggerizer] Could not sync with ${server}: ${err?.message ?? err}. Is it running, and is this app's origin allowed (--allow-origin)?`);
          }
        })
        .finally(() => {
          syncing = null;
        });
    }
    return syncing;
  }

  async function freshOperations(): Promise<OperationState[]> {
    if (server && Date.now() - lastSync > syncInterval) await sync();
    return operations();
  }

  function reportRequest(entry: Record<string, unknown>) {
    if (!report || !server) return;
    serverFetch("/api/log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry)
    }).catch(() => undefined);
  }

  async function select(selection: ScenarioSelection | ScenarioSelection[]): Promise<OperationState[]> {
    const list = Array.isArray(selection) ? selection : [selection];
    if (list.length === 0) throw new Error("Selection list cannot be empty.");
    if (server) {
      const result = await serverFetch("/api/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(list)
      });
      lastSync = 0;
      await sync();
      return result.operations;
    }
    const current = operations();
    const next = { ...scenarios };
    const keys: string[] = [];
    for (const item of list) {
      if (!item || typeof item.method !== "string" || typeof item.route !== "string") {
        throw new Error("Each selection needs a string `method` and `route`.");
      }
      const key = operationKey(item.method, item.route);
      const op = current.find(o => o.key === key && o.active) || current.find(o => o.key === key);
      if (!op) throw new Error(`No operation ${String(item.method).toUpperCase()} ${item.route} in the manifests.`);
      next[key] = applySelection(op, item, scenarios[key] ?? scenarioFromState(op));
      keys.push(key);
    }
    scenarios = next;
    persist();
    notify();
    const after = operations();
    return keys.map(k => after.find(o => o.key === k)!);
  }

  async function reset(filter: { method?: string; route?: string } = {}): Promise<void> {
    const all = !filter.method && !filter.route;
    // "Reset all" empties the state custom handlers keep, whichever side holds the choices.
    if (all) store.clear();
    if (server) {
      await serverFetch("/api/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(filter)
      });
      lastSync = 0;
      await sync();
      return;
    }
    const next: ScenarioMap = {};
    for (const [key, value] of Object.entries(scenarios)) {
      const [method, ...rest] = key.split(":");
      const matches =
        (!filter.method || method === String(filter.method).toLowerCase()) &&
        (!filter.route || rest.join(":") === filter.route);
      if (!matches) next[key] = value;
    }
    // Reset means "spec default", not "generated-time default": drop manifest scenarios too.
    scenarios = next;
    if (all && storageKey && hasStorage()) {
      try {
        localStorage.removeItem(storageKey);
      } catch {
        // storage blocked: choices stay in memory
      }
    } else {
      persist();
    }
    notify();
  }

  const allOps = manifests.flatMap(m => m.operations.map(op => ({ op, manifest: m })));
  const seen = new Set<string>();
  const unique = allOps.filter(({ op }) => (seen.has(op.key) ? false : (seen.add(op.key), true)));
  unique.sort((a, b) => routeSpecificity(a.op, b.op));

  // orval's handler for each operation, so a "generated" response is produced by exactly that
  // handler — not by whichever less specific route happens to match next in the chain.
  const shapeOf = (p: unknown) => {
    if (typeof p !== "string") return undefined;
    const stripped = p.replace(/^\*/, "").replace(/^https?:\/\/[^/]+/i, "");
    return stripped.replace(/:[^/]+/g, ":");
  };
  const fallbackFor = new Map<string, RequestHandler>();
  for (const { op, manifest } of unique) {
    const shape = toMswPath(op.route).replace(/:[^/]+/g, ":");
    const expectedShapes = new Set([shape, ...manifest.basePaths.map(b => `${b}${shape}`)]);
    const candidates = fallbackHandlers.filter(h => String((h as any).info?.method ?? "").toLowerCase() === op.method);
    const found =
      candidates.find(h => {
        const candidateShape = shapeOf((h as any).info?.path);
        return candidateShape !== undefined && expectedShapes.has(candidateShape);
      }) ||
      candidates.find(h => {
        const candidateShape = shapeOf((h as any).info?.path);
        if (!candidateShape || !candidateShape.endsWith(shape)) return false;
        const prefix = candidateShape.slice(0, -shape.length);
        // Only allow static base-path prefixes (never nested templated routes like `/owners/:id/pets`).
        return !prefix.includes(":");
      });
    if (found) fallbackFor.set(op.key, found);
  }

  const store = new Map<string, unknown>();

  /** Request paths an operation answers on: its route, every base path spelling of it, and its aliases. */
  function pathsFor(op: OperationState | (typeof unique)[number]["op"], manifest: SwaggerizerManifest): string[] {
    const canonical = [op.route, ...manifest.basePaths.map(b => b + op.route)];
    const paths = new Set(canonical);
    for (const [from, to] of Object.entries(manifest.aliases || {})) {
      for (const p of canonical) if (to && p.startsWith(to)) paths.add(from + p.slice(to.length));
    }
    return [...paths];
  }

  function respondWith(result: HandlerResult, method: string): Response {
    const contentType = result.contentType ?? (result.body !== undefined ? (typeof result.body === "string" ? "text/plain" : "application/json") : undefined);
    const headers: Record<string, string> = { ...(result.headers || {}), "X-Swaggerizer-Scenario": encodeHeaderValue(`${result.status}:handler`) };
    const noBody = result.status === 204 || result.status === 304 || method.toUpperCase() === "HEAD";
    const payload = noBody ? undefined : encodeBody(result.body, contentType);
    if (payload !== undefined && contentType) headers["Content-Type"] = contentType;
    return new HttpResponse(payload ?? null, { status: result.status, headers });
  }

  const unsupported = unique.filter(({ op }) => typeof (http as any)[op.method] !== "function");
  if (unsupported.length > 0) {
    console.warn(
      `[swaggerizer] msw has no handler for ${unsupported
        .map(({ op }) => `${op.method.toUpperCase()} ${op.route}`)
        .join(", ")} – those operations are not mocked.`
    );
  }

  const ownHandlers: RequestHandler[] = unique.flatMap(({ op, manifest }) => {
    const factory = (http as any)[op.method] as typeof http.get | undefined;
    // msw has no `http.trace`: register nothing rather than throw away every other handler.
    if (typeof factory !== "function") return [];
    return pathsFor(op, manifest).map(route => {
      const path = `${base}${toMswPath(route)}`;
      return factory(path, async ({ request, params: mswParams }) => {
        const started = Date.now();
        const state = (await freshOperations()).find(o => o.key === op.key && o.active);
        if (!state) return undefined;
        const override = parseScenarioHeader(request.headers.get(SCENARIO_HEADER));
        const url = new URL(request.url);
        const entry = { method: request.method, path: url.pathname + url.search, route: op.route, specId: op.specId };

        const custom = lookupByOperation(options.handlers, op);
        if (custom && !override && servesDefaultResponse(state)) {
          const text = request.method === "GET" || request.method === "HEAD" ? undefined : await request.clone().text();
          let body: unknown = text;
          if (text !== undefined) {
            try {
              body = text.trim() ? JSON.parse(text) : undefined;
            } catch {
              body = text;
            }
          }
          // MSW parsed the path parameters; map its sanitised names back to the spec's.
          const params: Record<string, string> = {};
          for (const [, name] of op.route.matchAll(/\{([^}]+)\}/g)) {
            const value = mswParams[name.replace(/[^A-Za-z0-9_]/g, "_")];
            // Tolerate malformed encoding (`/pets/100%`) instead of failing the whole handler.
            if (value !== undefined) params[name] = decodeSegment(String(Array.isArray(value) ? value[0] : value));
          }
          const headers: Record<string, string> = {};
          request.headers.forEach((value, key) => (headers[key] = value));
          const outcome = await custom(createHandlerContext({ operation: state, method: request.method, path: url.pathname, params, query: url.searchParams, headers, body, store }));
          if (isHandlerResult(outcome)) {
            if (state.delay > 0) await mswDelay(state.delay);
            reportRequest({ ...entry, status: outcome.status, example: "handler", ms: Date.now() - started });
            return respondWith(outcome, request.method);
          }
        }

        const resolved = resolveResponse(state, override);
        if (resolved.delay > 0) await mswDelay(resolved.delay);

        if (resolved.kind === "proxy") {
          reportRequest({ ...entry, status: 0, example: "proxy", ms: Date.now() - started });
          return passthrough();
        }

        const fallback = fallbackFor.get(op.key);
        if (fallback && resolved.variant === GENERATED && resolved.status >= 200 && resolved.status < 300) {
          // Let orval's faker handler for this operation produce the body.
          // orval only knows the canonical route, so hand it the de-aliased URL.
          const canonical = applyAliases(url.pathname, manifest.aliases)[0];
          const forFallback = canonical ? new Request(new URL(canonical + url.search, url.origin), request.clone()) : request.clone();
          const response = await getResponse([fallback], forFallback);
          if (response) {
            reportRequest({ ...entry, status: response.status, example: "generated (orval)", ms: Date.now() - started });
            return response;
          }
        }

        const headers: Record<string, string> = { ...(resolved.headers || {}), "X-Swaggerizer-Scenario": encodeHeaderValue(`${resolved.code}:${resolved.variant}`) };
        const noBody = resolved.status === 204 || resolved.status === 304 || request.method === "HEAD";
        const payload = noBody ? undefined : encodeBody(resolved.body, resolved.contentType);
        if (payload !== undefined && resolved.contentType) headers["Content-Type"] = resolved.contentType;
        reportRequest({ ...entry, status: resolved.status, example: resolved.variant, ms: Date.now() - started });
        return new HttpResponse(payload ?? null, { status: resolved.status, headers });
      });
    });
  });

  // Operations left out by `include` / `exclude` go to the real API, even where a mocked route
  // with a parameter (or orval's handler for it) would also match their path.
  const removedHandlers: RequestHandler[] = manifests.flatMap(manifest =>
    (manifest.removed ?? []).flatMap(removed => {
      const factory = (http as any)[removed.method] as typeof http.get | undefined;
      const key = operationKey(removed.method, removed.route);
      if (typeof factory !== "function" || seen.has(key)) return [];
      const shadowed = unique.some(({ op }) => op.method === removed.method && isMoreSpecific(removed.route, op.route));
      if (!shadowed) return [];
      const specific = unique.filter(({ op }) => op.method === removed.method && !isMoreSpecific(removed.route, op.route));
      return pathsFor({ ...removed } as OperationState, manifest).map(route =>
        factory(`${base}${toMswPath(route)}`, ({ request }) => {
          const { pathname } = new URL(request.url);
          // A mocked route at least as specific as this one still answers.
          const mocked = specific.some(({ op, manifest: m }) =>
            matchOperation([{ ...op, active: true }], op.method, pathname, m.basePaths, m.aliases)
          );
          return mocked ? undefined : passthrough();
        })
      );
    })
  );

  if (server) void sync();

  return {
    handlers: [...removedHandlers, ...ownHandlers, ...fallbackHandlers],
    manifests,
    operations,
    select,
    reset,
    scenarios: () => ({ ...scenarios }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sync: async () => {
      lastSync = 0;
      await sync();
    },
    server
  };
}
