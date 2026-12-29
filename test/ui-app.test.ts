import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const appJsPath = path.join(__dirname, "..", "src", "ui", "app.js");
const appJsSource = fs.readFileSync(appJsPath, "utf8");

class MockClassList {
  set = new Set<string>();
  toggle(name: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(name)) this.set.delete(name);
      else this.set.add(name);
    } else if (force) {
      this.set.add(name);
    } else {
      this.set.delete(name);
    }
  }
  contains(name: string) {
    return this.set.has(name);
  }
}

class MockElement {
  tagName: string;
  id = "";
  className = "";
  classList = new MockClassList();
  textContent = "";
  value = "";
  checked = false;
  hidden = false;
  open = false;
  disabled = false;
  content = "";
  parent: MockElement | null = null;
  children: Array<MockElement | { text: string }> = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(e: any) => void>>();

  constructor(tag: string, id = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, extra: Record<string, any> = {}) {
    const event = { target: this, preventDefault() {}, ...extra };
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  appendChild(child: any) {
    if (child instanceof MockElement) child.parent = this;
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes: any[]) {
    this.children = [];
    for (const n of nodes) {
      this.appendChild(n instanceof MockElement ? n : { text: String(n) });
    }
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(c => c !== this);
    this.parent = null;
  }

  select() {}
  focus() {}
  blur() {}
  scrollIntoView() {}

  closest(selector: string): MockElement | null {
    const cls = selector.startsWith(".") ? selector.slice(1) : "";
    let cur: MockElement | null = this;
    while (cur) {
      if (cls && cur.className.split(/\s+/).includes(cls)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  walk(pred: (el: MockElement) => boolean): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      if (pred(node)) out.push(node);
      for (const c of node.children) if (c instanceof MockElement) visit(c);
    };
    visit(this);
    return out;
  }

  querySelector(sel: string): MockElement | null {
    return this.walk(el => {
      if (sel.startsWith(".")) return el.className.split(/\s+/).includes(sel.slice(1));
      if (sel.startsWith("#")) return el.id === sel.slice(1);
      return el.tagName.toLowerCase() === sel.toLowerCase();
    })[0] ?? null;
  }

  textAll(): string {
    let out = this.textContent;
    for (const c of this.children) {
      out += c instanceof MockElement ? c.textAll() : c.text;
    }
    return out;
  }
}

function makeState() {
  return {
    endpoint: "swaggerizer",
    specs: [
      {
        id: "pets",
        file: "/specs/pets.yaml",
        name: "pets.yaml",
        title: "Petstore",
        version: "1.0.0",
        specVersion: "3.0.3",
        enabled: true,
        loadedAt: "2026-01-01T00:00:00Z",
        warnings: ["Minor warning"],
        basePaths: ["/v1"],
        proxyTarget: "https://api.example.com",
        operationCount: 3
      },
      {
        id: "users",
        file: "/specs/users.json",
        name: "users.json",
        title: "Users",
        version: "2.0",
        specVersion: "2.0",
        enabled: false,
        loadedAt: "2026-01-01T00:00:00Z",
        warnings: [],
        basePaths: [],
        operationCount: 1
      },
      {
        id: "broken",
        file: "/specs/broken.yaml",
        name: "broken.yaml",
        enabled: true,
        loadedAt: "2026-01-01T00:00:00Z",
        error: "Bad YAML",
        warnings: [],
        basePaths: [],
        operationCount: 0
      },
      {
        id: "empty",
        file: "/specs/empty.yaml",
        name: "empty.yaml",
        enabled: true,
        loadedAt: "2026-01-01T00:00:00Z",
        warnings: [],
        basePaths: [],
        operationCount: 0
      }
    ],
    operations: [
      {
        key: "get:/pets/{petId}",
        method: "get",
        route: "/pets/{petId}",
        specId: "pets",
        operationId: "showPet",
        summary: "Show one pet",
        tags: ["pets"],
        deprecated: true,
        responses: [
          { code: "200", status: 200, description: "ok", contentTypes: ["application/json"], hasBody: true, examples: [{ name: "dog", summary: "A dog", value: { id: 1 } }] },
          { code: "204", status: 204, contentTypes: [], hasBody: false, examples: [] },
          { code: "500", status: 500, contentTypes: ["application/json"], hasBody: true, examples: [], generated: { err: true } }
        ],
        defaultCode: "200",
        defaultExample: "dog",
        mode: "mock",
        selectedCode: "200",
        selectedExample: "dog",
        delay: 100,
        modified: true,
        active: true
      },
      {
        key: "post:/pets",
        method: "post",
        route: "/pets",
        specId: "pets",
        operationId: "createPet",
        tags: ["pets"],
        responses: [],
        defaultCode: "200",
        defaultExample: "empty",
        mode: "custom",
        selectedCode: "200",
        selectedExample: "empty",
        delay: 0,
        custom: { status: 201, body: { created: true }, contentType: "application/json" },
        modified: true,
        active: true
      },
      {
        key: "delete:/pets/{petId}",
        method: "delete",
        route: "/pets/{petId}",
        specId: "pets",
        tags: [],
        responses: [{ code: "204", status: 204, contentTypes: [], hasBody: false, examples: [] }],
        defaultCode: "204",
        defaultExample: "empty",
        mode: "proxy",
        selectedCode: "204",
        selectedExample: "empty",
        delay: 0,
        modified: true,
        active: false,
        shadowedBy: "other"
      },
      {
        key: "get:/users",
        method: "get",
        route: "/users",
        specId: "users",
        tags: [],
        responses: [],
        defaultCode: "200",
        defaultExample: "empty",
        mode: "mock",
        selectedCode: "200",
        selectedExample: "empty",
        delay: 0,
        modified: false,
        active: false
      }
    ],
    changes: [
      {
        specId: "pets",
        title: "Petstore",
        baseline: "snapshot",
        fromVersion: "1.0.0",
        toVersion: "2.0.0",
        added: ["GET /owners"],
        removed: ["DELETE /old"],
        changed: ["GET /pets/{petId}"],
        changes: [
          { severity: "breaking", kind: "operation-removed", operation: "DELETE /old", location: "path", message: "Operation removed" }
        ],
        counts: { breaking: 1, warning: 0, info: 0 }
      }
    ],
    validation: {
      mode: "warn",
      perSpec: { pets: "enforce" },
      operations: []
    }
  };
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 15));
}

describe("admin UI (src/ui/app.js)", () => {
  test("renders specs, stats, changes, operations, drawers, try-it, custom editor, filters, actions, and live log", async () => {
    const state = makeState();
    let epoch = "epoch-1";
    let logEntries = [
      {
        id: 1,
        time: "2026-01-01T12:00:00Z",
        method: "GET",
        path: "/pets/1",
        status: 200,
        example: "dog",
        specId: "pets",
        source: "server",
        ms: 4,
        validation: { request: [{ location: "query.limit", message: "must be integer" }] }
      },
      {
        id: 2,
        time: "2026-01-01T12:00:01Z",
        method: "POST",
        path: "/pets",
        status: 0,
        example: "empty",
        source: "msw",
        validation: { request: [], skipped: "unsupported-media-type" }
      }
    ];
    let nextTryFail = false;
    let nextSelectFail = false;

    const elements = new Map<string, MockElement>();
    const ids = [
      "stats",
      "conn",
      "spec-list",
      "method-filters",
      "filter-text",
      "filter-modified",
      "content",
      "log",
      "log-empty",
      "toasts",
      "reload-btn",
      "reset-all-btn",
      "clear-log-btn",
      "live-popover"
    ];
    for (const id of ids) elements.set(id, new MockElement("div", id));
    const connText = new MockElement("span");
    connText.className = "conn-text";
    elements.get("conn")!.appendChild(connText);

    const meta = new MockElement("meta");
    meta.content = "/swaggerizer";
    const body = new MockElement("body");
    const docListeners = new Map<string, Array<(e: any) => void>>();

    const document = {
      body,
      hidden: false,
      activeElement: null as MockElement | null,
      createElement: (tag: string) => new MockElement(tag),
      createTextNode: (text: string) => ({ text }),
      getElementById(id: string) {
        if (elements.has(id)) return elements.get(id)!;
        for (const rootEl of elements.values()) {
          const found = rootEl.walk(e => e.id === id)[0];
          if (found) return found;
        }
        return null;
      },
      querySelector: (sel: string) => (sel.includes("swaggerizer-base") ? meta : null),
      execCommand: () => true,
      addEventListener(type: string, fn: (e: any) => void) {
        docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
      }
    };

    const intervals: Array<() => void> = [];
    const timeouts: Array<() => void> = [];
    const copied: string[] = [];

    const mockFetch = async (url: string, init?: any) => {
      if (url === "/swaggerizer/api/state") {
        return { ok: true, status: 200, json: async () => structuredClone(state) };
      }
      if (url.startsWith("/swaggerizer/api/log")) {
        const since = Number(new URL("http://localhost" + url).searchParams.get("since") || 0);
        const filtered = logEntries.filter(e => e.id > since);
        return { ok: true, status: 200, json: async () => ({ entries: filtered, epoch }) };
      }
      if (url === "/swaggerizer/api/select") {
        if (nextSelectFail) {
          nextSelectFail = false;
          return { ok: false, status: 400, json: async () => ({ error: "Bad selection" }) };
        }
        const payload = JSON.parse(init.body);
        const op = state.operations.find(o => o.method === payload.method && o.route === payload.route)!;
        if (payload.mode) op.mode = payload.mode;
        if (payload.code) op.selectedCode = payload.code;
        if (payload.example) op.selectedExample = payload.example;
        if (payload.delay !== undefined) op.delay = payload.delay;
        if (payload.custom) op.custom = payload.custom;
        return { ok: true, status: 200, json: async () => ({ operations: [structuredClone(op)] }) };
      }
      if (url === "/swaggerizer/api/reset") {
        return { ok: true, status: 200, json: async () => ({ reset: 1, state: structuredClone(state) }) };
      }
      if (url === "/swaggerizer/api/spec") {
        const payload = JSON.parse(init.body);
        const spec = state.specs.find(s => s.id === payload.id)!;
        spec.enabled = payload.enabled;
        return { ok: true, status: 200, json: async () => ({ spec: structuredClone(spec), state: structuredClone(state) }) };
      }
      if (url === "/swaggerizer/api/reload") {
        return { ok: true, status: 200, json: async () => structuredClone(state) };
      }
      // Try-it mock requests
      if (nextTryFail) {
        nextTryFail = false;
        throw new Error("Connection refused");
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ tried: url, method: init.method })
      };
    };

    const sandbox: Record<string, any> = {
      document,
      window: { isSecureContext: true },
      location: { origin: "http://localhost:8080" },
      navigator: { clipboard: { writeText: async (t: string) => void copied.push(t) } },
      performance: { now: () => 10 },
      URLSearchParams,
      Date,
      Set,
      Map,
      Array,
      Object,
      String,
      Number,
      Boolean,
      JSON,
      Math,
      RegExp,
      Error,
      Promise,
      isNaN,
      encodeURIComponent,
      fetch: mockFetch,
      setInterval: (fn: () => void) => {
        intervals.push(fn);
        return intervals.length;
      },
      setTimeout: (fn: () => void) => {
        timeouts.push(fn);
        return timeouts.length;
      }
    };

    const context = vm.createContext(sandbox);
    new vm.Script(appJsSource, { filename: appJsPath }).runInContext(context);
    await flush();

    // Initial render populated stats, specs, methods, operations, changes, and log
    assert.match(elements.get("stats")!.textAll(), /validation/);
    assert.match(elements.get("stats")!.textAll(), /breaking change/);
    assert.equal(elements.get("spec-list")!.children.length, 4);
    assert.ok(elements.get("log")!.children.length >= 2);

    // Toggle change details
    const details = elements.get("content")!.querySelector("details")!;
    details.open = false;
    details.dispatch("toggle");

    // Toggle a spec switch + click Jump to endpoints
    const specSwitch = elements.get("spec-list")!.querySelector("input")!;
    specSwitch.checked = false;
    specSwitch.dispatch("change");
    await flush();
    specSwitch.checked = true;
    specSwitch.dispatch("change");
    await flush();
    const jumpBtn = elements.get("spec-list")!.walk(e => e.textContent === "Jump to endpoints")[0];
    jumpBtn.dispatch("click");

    // Open preview & try drawer, edit URL, send GET try-it, then trigger try-it error
    const toggleBtn = document.getElementById("op-pets-get__pets__petId_-toggle")!;
    toggleBtn.dispatch("click");
    const tryInput = document.getElementById("op-pets-get__pets__petId_-url")!;
    tryInput.value = "pets/42";
    tryInput.dispatch("input");
    const tryForm = elements.get("content")!.walk(e => e.className === "try-row")[0];
    tryForm.dispatch("submit");
    await flush();
    nextTryFail = true;
    elements.get("content")!.walk(e => e.className === "try-row")[0].dispatch("submit");
    await flush();

    // Copy link (clipboard) + Copy curl (fallbackCopy path)
    document.getElementById("op-pets-get__pets__petId_-link")!.dispatch("click");
    await flush();
    assert.ok(copied.length >= 1);
    sandbox.window.isSecureContext = false;
    document.getElementById("op-pets-get__pets__petId_-curl")!.dispatch("click");

    // Radio variant selection, delay change, mode switch, and select error path
    const radios = elements.get("content")!.walk(e => e.tagName === "INPUT" && e.getAttribute("type") === "radio");
    radios[1].dispatch("change");
    await flush();
    const delayInput = document.getElementById("op-pets-get__pets__petId_-delay")!;
    delayInput.value = "250";
    delayInput.dispatch("change");
    await flush();

    nextSelectFail = true;
    document.getElementById("op-pets-get__pets__petId_-mode-proxy")!.dispatch("click");
    await flush();

    // Custom editor: invalid JSON with contentType blocked, invalid JSON without contentType warns, valid JSON submits
    const ctypeInput = document.getElementById("op-pets-post__pets-ctype")!;
    const bodyInput = document.getElementById("op-pets-post__pets-body")!;
    const customForm = elements.get("content")!.walk(e => e.className === "custom-editor")[0];
    bodyInput.value = "{bad";
    bodyInput.dispatch("input");
    customForm.dispatch("submit");
    ctypeInput.value = "";
    ctypeInput.dispatch("input");
    customForm.dispatch("submit");
    await flush();
    // Try POST try-it too
    const postToggle = document.getElementById("op-pets-post__pets-toggle")!;
    postToggle.dispatch("click");
    const tryForms = elements.get("content")!.walk(e => e.className === "try-row");
    tryForms[1].dispatch("submit");
    await flush();

    // Filters: method chip, text filter, modified checkbox, no-match empty state
    elements.get("method-filters")!.querySelector("button")!.dispatch("click");
    elements.get("filter-text")!.value = "nonexistent-route";
    elements.get("filter-text")!.dispatch("input");
    assert.match(elements.get("content")!.textAll(), /No endpoints match/);
    elements.get("filter-text")!.value = "";
    elements.get("filter-text")!.dispatch("input");
    elements.get("filter-modified")!.checked = true;
    elements.get("filter-modified")!.dispatch("change");
    elements.get("filter-modified")!.checked = false;
    elements.get("filter-modified")!.dispatch("change");
    elements.get("method-filters")!.querySelector("button")!.dispatch("click");

    // Reset one, reload, reset all, clear log
    document.getElementById("op-pets-get__pets__petId_-reset")!.dispatch("click");
    await flush();
    elements.get("reload-btn")!.dispatch("click");
    await flush();
    elements.get("reset-all-btn")!.dispatch("click");
    await flush();
    elements.get("clear-log-btn")!.dispatch("click");
    assert.equal(elements.get("log")!.children.length, 0);

    // Log polling: simulate server restart via new epoch
    epoch = "epoch-2";
    logEntries = [{ id: 1, time: "2026-01-01T12:05:00Z", method: "GET", path: "/after-restart", status: 200, example: "dog", specId: "pets", source: "server", ms: 2, validation: undefined as any }];
    for (const fn of intervals) fn();
    await flush();
    assert.equal(elements.get("log")!.children.length, 1);

    // Visibility change + toast removal timers
    for (const fn of docListeners.get("visibilitychange") ?? []) fn({});
    await flush();
    for (const fn of timeouts) fn();
  });

  test("omits validation and breaking-change stats without rendering literal 'null' (#67), and collapses each API", async () => {
    const state = makeState();
    state.changes = [];
    state.validation = { mode: "off", perSpec: {}, operations: [] };

    const elements = new Map<string, MockElement>();
    for (const id of [
      "stats",
      "conn",
      "spec-list",
      "method-filters",
      "filter-text",
      "filter-modified",
      "content",
      "log",
      "log-empty",
      "toasts",
      "reload-btn",
      "reset-all-btn",
      "clear-log-btn",
      "live-popover"
    ]) {
      elements.set(id, new MockElement("div", id));
    }
    const connText = new MockElement("span");
    connText.className = "conn-text";
    elements.get("conn")!.appendChild(connText);

    const meta = new MockElement("meta");
    meta.content = "/swaggerizer";
    const document = {
      body: new MockElement("body"),
      activeElement: null,
      hidden: false,
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelector: (sel: string) => (sel.includes("swaggerizer-base") ? meta : null),
      createElement: (tag: string) => new MockElement(tag),
      createTextNode: (text: string) => ({ text }),
      addEventListener() {},
      execCommand: () => true
    };
    const fetch = async (url: string) => {
      if (url.endsWith("/api/state")) {
        return { ok: true, status: 200, json: async () => state, text: async () => JSON.stringify(state) };
      }
      if (url.includes("/api/log")) {
        return { ok: true, status: 200, json: async () => ({ epoch: "e1", entries: [] }), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    };

    vm.runInNewContext(appJsSource, {
      document,
      window: { location: { origin: "http://localhost:8080" } },
      location: { origin: "http://localhost:8080" },
      navigator: {},
      fetch,
      setTimeout: () => 1,
      setInterval: () => 1,
      clearTimeout() {},
      clearInterval() {},
      URLSearchParams,
      Date,
      JSON,
      Object,
      Array,
      Set,
      Map,
      RegExp,
      Number,
      String,
      Boolean,
      Math,
      Error,
      encodeURIComponent,
      decodeURIComponent
    });

    await flush();

    const statsEl = elements.get("stats")!;
    assert.equal(statsEl.children.length, 3);
    assert.doesNotMatch(statsEl.textAll(), /\bnull\b/);
    assert.match(statsEl.textAll(), /specs on/);
    assert.match(statsEl.textAll(), /endpoints served/);
    assert.match(statsEl.textAll(), /switched/);

    // Each API starts as one row (method, route, badges); its toggle shows and hides the rest.
    const content = elements.get("content")!;
    const cards = () => content.walk(e => e.className.split(" ").includes("op"));
    const toggle = (card: MockElement) => card.querySelector(".op-head")!;
    const details = (card: MockElement) => card.querySelector(".op-details")!;
    assert.ok(cards().length > 1);
    for (const card of cards()) {
      assert.equal(details(card).hidden, true);
      assert.equal(toggle(card).getAttribute("aria-expanded"), "false");
      assert.equal(toggle(card).getAttribute("aria-controls"), details(card).id);
    }
    assert.match(toggle(cards()[0]).textAll(), /get.*\/pets\/\{petId\}.*switched/i);
    assert.doesNotMatch(toggle(cards()[0]).textAll(), /Show one pet/);

    toggle(cards()[0]).dispatch("click");
    assert.equal(details(cards()[0]).hidden, false);
    assert.equal(toggle(cards()[0]).getAttribute("aria-expanded"), "true");
    assert.match(details(cards()[0]).textAll(), /Show one pet/);
    assert.equal(details(cards()[1]).hidden, true, "other APIs stay collapsed");

    // A filter re-renders the list and must not lose what is open.
    elements.get("filter-text")!.dispatch("input");
    assert.equal(details(cards()[0]).hidden, false);

    toggle(cards()[0]).dispatch("click");
    assert.equal(details(cards()[0]).hidden, true);
  });

  test("checks pullable specs on load, pulls one and shows the result in a popover", async () => {
    const elements = new Map<string, MockElement>();
    const element = (id: string) => {
      if (!elements.has(id)) elements.set(id, new MockElement("div", id));
      return elements.get(id)!;
    };
    const connText = new MockElement("span");
    connText.className = "conn-text";
    element("conn").appendChild(connText);
    const meta = new MockElement("meta");
    meta.content = "/swaggerizer";

    const state = makeState();
    Object.assign(state.specs[0], { pullable: true, live: "https://api.example/spec.json", localPath: "specs/pets.yaml" });
    const report = state.changes[0];
    const calls: Array<[string, unknown]> = [];
    const answers: Record<string, unknown> = {
      "/swaggerizer/api/live": { results: [{ id: "pets", status: "behind", updated: false, report }] },
      "/swaggerizer/api/pull": { results: [{ id: "pets", status: "current", updated: true, report }], state }
    };

    const context = vm.createContext({
      URLSearchParams,
      document: {
        hidden: false,
        createElement: (tag: string) => new MockElement(tag),
        createTextNode: (text: string) => ({ text }),
        getElementById: (id: string) => {
          for (const root of elements.values()) {
            const found = root.walk(e => e.id === id)[0];
            if (found) return found;
          }
          return /^(pull|live)-(pets|users|all)$/.test(id) ? null : element(id);
        },
        querySelector: () => meta,
        addEventListener: () => {}
      },
      location: { origin: "http://localhost:8080" },
      fetch: async (url: string, init?: any) => {
        if (init?.method === "POST") calls.push([url, JSON.parse(init.body)]);
        const json = answers[url] ?? (url.includes("/api/log") ? { entries: [] } : state);
        return { ok: true, status: 200, json: async () => structuredClone(json) };
      },
      setInterval: () => 0,
      setTimeout: () => 0
    });
    new vm.Script(appJsSource).runInContext(context);
    await flush();

    const specList = () => element("spec-list").textAll();
    assert.match(specList(), /https:\/\/api\.example\/spec\.json/);
    assert.match(specList(), /Out of step with live/);
    assert.deepEqual(calls, [["/swaggerizer/api/live", { id: "pets" }]]);

    element("spec-list").walk(e => e.id === "live-pets")[0].dispatch("click");
    assert.equal(element("live-popover").hidden, false);
    assert.match(element("live-popover").textAll(), /1 contract change: 1 breaking/);

    element("spec-list").walk(e => e.id === "pull-pets")[0].dispatch("click");
    await flush();
    assert.deepEqual(calls[1], ["/swaggerizer/api/pull", { id: "pets" }]);
    assert.equal(calls.length, 2);
    assert.match(specList(), /In step with live/);
    assert.match(element("live-popover").textAll(), /swaggerizer generate/);
    assert.match(element("live-popover").textAll(), /Operation removed/);

    // A second pullable spec: Pull all appears, sends no id and keeps a result per spec.
    Object.assign(state.specs[1], { pullable: true, live: "https://api.example/users.json", revision: "1" });
    answers["/swaggerizer/api/live"] = { results: [{ id: "users", status: "current", updated: false }] };
    answers["/swaggerizer/api/pull"] = {
      results: [
        { id: "pets", status: "current", updated: false },
        { id: "users", status: "failed", updated: false, error: "answered 500" }
      ],
      state
    };
    element("spec-list").walk(e => e.id === "pull-pets")[0].dispatch("click");
    await flush();
    element("spec-list").walk(e => e.id === "pull-all")[0].dispatch("click");
    await flush();
    assert.deepEqual(calls.at(-1), ["/swaggerizer/api/pull", {}]);
    assert.match(element("toasts").textAll(), /Pulled 2 specs: 0 updated, 1 already up to date, 1 failed/);
    assert.match(specList(), /Pull failed/);
    assert.match(specList(), /In step with live/);
  });
});
