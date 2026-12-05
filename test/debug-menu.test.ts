import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mountDebugMenu } from "../src/debug-menu";
import type { SwaggerizerMocks } from "../src/msw";
import type { OperationState, SwaggerizerManifest } from "../src/types";

class FakeNode {
  tagName: string;
  className = "";
  textContent = "";
  value = "";
  selected = false;
  checked = false;
  scrollTop = 0;
  parent: FakeNode | null = null;
  children: Array<FakeNode | string> = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(e: any) => void>>();
  shadowRoot: FakeShadowRoot | null = null;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }

  dispatch(type: string, event: Record<string, any> = {}) {
    const payload = { target: this, preventDefault() {}, ...event };
    for (const fn of this.listeners.get(type) ?? []) fn(payload);
  }

  append(...items: Array<FakeNode | string>) {
    for (const item of items) {
      if (item instanceof FakeNode) item.parent = this;
      this.children.push(item);
    }
  }

  replaceChildren(...items: Array<FakeNode | string>) {
    this.children = [];
    this.append(...items);
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(c => c !== this);
    this.parent = null;
  }

  attachShadow(_init: { mode: string }) {
    this.shadowRoot = new FakeShadowRoot();
    return this.shadowRoot;
  }

  focus() {
    if (this.ownerShadow) this.ownerShadow.activeElement = this;
  }

  get ownerShadow(): FakeShadowRoot | null {
    let cur: any = this;
    while (cur) {
      if (cur instanceof FakeShadowRoot) return cur;
      cur = cur.parent;
    }
    return null;
  }

  walk(pred: (n: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      if (pred(node)) out.push(node);
      for (const child of node.children) {
        if (child instanceof FakeNode) visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const parts = selector.trim().split(/\s+/);
    const matchOne = (node: FakeNode, sel: string) => {
      if (sel.startsWith(".")) return node.className.split(/\s+/).includes(sel.slice(1));
      return node.tagName.toLowerCase() === sel.toLowerCase();
    };
    if (parts.length === 1) return this.walk(n => matchOne(n, parts[0]));
    const roots = this.walk(n => matchOne(n, parts[0]));
    return roots.flatMap(r => r.walk(n => n !== r && matchOne(n, parts[1])));
  }
}

class FakeShadowRoot extends FakeNode {
  activeElement: FakeNode | null = null;
  constructor() {
    super("#shadow");
  }
}

function createFakeDocument() {
  const body = new FakeNode("body");
  const docListeners = new Map<string, Array<(e: any) => void>>();
  return {
    body,
    hidden: false,
    createElement: (tag: string) => new FakeNode(tag),
    addEventListener(type: string, fn: (e: any) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: any) => void) {
      const list = docListeners.get(type);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatch(type: string, event: Record<string, any> = {}) {
      for (const fn of docListeners.get(type) ?? []) fn(event);
    }
  };
}

function makeFakeMocks(opts: { server?: string; failNextSelect?: boolean; empty?: boolean } = {}) {
  const manifests: SwaggerizerManifest[] = opts.empty
    ? []
    : [
        { specId: "pets", title: "Pets API", basePaths: [], operations: [] },
        { specId: "users", title: "Users API", basePaths: [], operations: [] }
      ];
  let ops: OperationState[] = opts.empty
    ? []
    : [
        {
          key: "get:/pets",
          method: "get",
          route: "/pets",
          specId: "pets",
          operationId: "listPets",
          summary: "List pets",
          tags: ["pets"],
          responses: [
            {
              code: "200",
              status: 200,
              contentTypes: ["application/json"],
              hasBody: true,
              examples: [{ name: "twoPets", value: [{ id: 1 }] }]
            },
            {
              code: "204",
              status: 204,
              contentTypes: [],
              hasBody: false,
              examples: []
            },
            {
              code: "500",
              status: 500,
              contentTypes: ["application/json"],
              hasBody: true,
              examples: [],
              generated: { message: "err" }
            }
          ],
          defaultCode: "200",
          defaultExample: "twoPets",
          mode: "mock",
          selectedCode: "200",
          selectedExample: "twoPets",
          delay: 0,
          modified: false,
          active: true
        },
        {
          key: "post:/users",
          method: "post",
          route: "/users",
          specId: "users",
          operationId: "createUser",
          tags: ["users"],
          responses: [
            {
              code: "201",
              status: 201,
              contentTypes: ["application/json"],
              hasBody: true,
              examples: [],
              generated: { id: 1 }
            }
          ],
          defaultCode: "201",
          defaultExample: "generated",
          mode: "mock",
          selectedCode: "201",
          selectedExample: "generated",
          delay: 0,
          modified: false,
          active: true
        }
      ];

  const listeners = new Set<() => void>();
  const calls: Array<{ action: string; arg?: any }> = [];
  let failNext = Boolean(opts.failNextSelect);

  const mocks: SwaggerizerMocks = {
    handlers: [],
    manifests,
    operations: () => ops,
    scenarios: () => ({}),
    server: opts.server,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async sync() {
      calls.push({ action: "sync" });
    },
    async select(sel: any) {
      calls.push({ action: "select", arg: sel });
      if (failNext) {
        failNext = false;
        throw new Error("Invalid selection");
      }
      const item = Array.isArray(sel) ? sel[0] : sel;
      ops = ops.map(o => {
        if (o.method !== item.method || o.route !== item.route) return o;
        return {
          ...o,
          mode: item.mode ?? o.mode,
          selectedCode: item.code ?? o.selectedCode,
          selectedExample: item.example ?? o.selectedExample,
          delay: item.delay !== undefined ? item.delay : o.delay,
          custom: item.custom ?? (item.mode === "custom" ? { status: 200, body: { a: 1 } } : o.custom),
          modified: true
        };
      });
      listeners.forEach(fn => fn());
      return ops;
    },
    async reset(filter?: any) {
      calls.push({ action: "reset", arg: filter });
      ops = ops.map(o =>
        !filter || (o.method === filter.method && o.route === filter.route)
          ? { ...o, mode: "mock", selectedCode: o.defaultCode, selectedExample: o.defaultExample, delay: 0, custom: undefined, modified: false }
          : o
      );
      listeners.forEach(fn => fn());
    }
  };

  return { mocks, calls, setFailNext: (v: boolean) => (failNext = v) };
}

describe("debug-menu", () => {
  test("throws when mounted outside a browser document", () => {
    const prevDoc = (globalThis as any).document;
    delete (globalThis as any).document;
    try {
      const { mocks } = makeFakeMocks();
      assert.throws(() => mountDebugMenu(mocks), /needs a browser document/);
    } finally {
      (globalThis as any).document = prevDoc;
    }
  });

  test("renders, toggles via API/button/shortcut, filters, switches variants, edits custom responses and destroys cleanly", async () => {
    const doc = createFakeDocument();
    const prevDoc = (globalThis as any).document;
    const prevRaf = (globalThis as any).requestAnimationFrame;
    (globalThis as any).document = doc;
    (globalThis as any).requestAnimationFrame = (cb: () => void) => {
      cb();
      return 1;
    };

    try {
      const { mocks, calls, setFailNext } = makeFakeMocks({ server: "http://localhost:8080/swaggerizer" });
      const menu = mountDebugMenu(mocks, { position: "top-left", title: "My Mocks", open: false });
      try {
        const host = doc.body.children[0] as FakeNode;
        const shadow = host.shadowRoot!;
        assert.equal(shadow.querySelector(".panel"), null, "closed initially");

        // Open via keyboard shortcut Alt+Shift+S
        let prevented = false;
        doc.dispatch("keydown", { altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, key: "s", code: "KeyS", preventDefault: () => (prevented = true) });
        assert.equal(prevented, true);
        assert.ok(shadow.querySelector(".panel"), "opened by shortcut");

        // Multiple manifests show group headers
        const groups = shadow.querySelectorAll(".group");
        assert.deepEqual(groups.map(g => g.textContent), ["Pets API", "Users API"]);

        // Switch to named variant, proxy, and custom
        const selectEl = shadow.querySelector("select")!;
        selectEl.value = "500\u0000generated";
        selectEl.dispatch("change");
        await new Promise(r => setImmediate(r));
        assert.equal(calls.at(-1)!.arg.code, "500");

        const delayEl = shadow.querySelector(".delay")!;
        delayEl.value = "250";
        delayEl.dispatch("change");
        await new Promise(r => setImmediate(r));
        assert.equal(calls.at(-1)!.arg.delay, 250);

        // Switch to proxy
        shadow.querySelector("select")!.value = "__proxy__";
        shadow.querySelector("select")!.dispatch("change");
        await new Promise(r => setImmediate(r));
        assert.equal(calls.at(-1)!.arg.mode, "proxy");

        // Switch to custom mode and edit status + body + apply
        shadow.querySelector("select")!.value = "__custom__";
        shadow.querySelector("select")!.dispatch("change");
        await new Promise(r => setImmediate(r));
        assert.ok(shadow.querySelector(".custom"), "custom editor rendered");

        const statusInput = shadow.querySelectorAll(".custom input")[0];
        statusInput.value = "418";
        statusInput.dispatch("input");
        const bodyArea = shadow.querySelector("textarea")!;
        bodyArea.value = '{"teapot":true}';
        bodyArea.dispatch("input");

        // While textarea is focused, render() does not clobber the editor
        shadow.activeElement = bodyArea;
        menu.open();
        assert.equal(shadow.querySelector("textarea"), bodyArea);
        shadow.activeElement = null;

        // Apply with an error first so error banner renders
        setFailNext(true);
        const applyBtn = shadow.querySelector(".primary")!;
        applyBtn.dispatch("click");
        await new Promise(r => setImmediate(r));
        assert.equal(shadow.querySelector(".err")?.textContent, "Invalid selection");

        // Set status & body on the re-rendered editor and apply successfully
        shadow.querySelectorAll(".custom input")[0].value = "418";
        shadow.querySelector("textarea")!.value = '{"teapot":true}';
        shadow.querySelector(".primary")!.dispatch("click");
        await new Promise(r => setImmediate(r));
        assert.equal(calls.at(-1)!.arg.custom.status, 418);

        // Filter operations (match and no-match)
        const searchInput = shadow.querySelector(".search input")!;
        searchInput.value = "users";
        searchInput.dispatch("input");
        assert.equal(shadow.querySelectorAll(".op").length, 1);

        searchInput.value = "does-not-exist";
        searchInput.dispatch("input");
        assert.equal(shadow.querySelector(".empty")?.textContent, "No operations match.");

        searchInput.value = "";
        searchInput.dispatch("input");

        // Single reset button on modified op + Reset all + Close button
        const resetBtns = shadow.querySelectorAll("button").filter(b => b.textContent === "Reset");
        assert.ok(resetBtns.length >= 1);
        resetBtns[0].dispatch("click");
        await new Promise(r => setImmediate(r));

        const resetAllBtn = shadow.querySelectorAll("button").find(b => b.textContent === "Reset all")!;
        resetAllBtn.dispatch("click");
        await new Promise(r => setImmediate(r));
        assert.equal(calls.at(-1)!.action, "reset");

        // Close via close button, toggle via launcher button, open/close API
        const closeBtn = shadow.querySelectorAll("button").find(b => b.getAttribute("aria-label") === "Close")!;
        closeBtn.dispatch("click");
        assert.equal(shadow.querySelector(".panel"), null);

        shadow.querySelector(".launcher")!.dispatch("click");
        assert.ok(shadow.querySelector(".panel"));
        menu.close();
        assert.equal(shadow.querySelector(".panel"), null);
        menu.toggle();
        assert.ok(shadow.querySelector(".panel"));
      } finally {
        menu.destroy();
      }
      assert.equal(doc.body.children.length, 0);
    } finally {
      (globalThis as any).document = prevDoc;
      (globalThis as any).requestAnimationFrame = prevRaf;
    }
  });

  test("handles empty manifests, disabled shortcut, and custom container", () => {
    const doc = createFakeDocument();
    const container = new FakeNode("div");
    const prevDoc = (globalThis as any).document;
    const prevRaf = (globalThis as any).requestAnimationFrame;
    (globalThis as any).document = doc;
    (globalThis as any).requestAnimationFrame = (cb: () => void) => {
      cb();
      return 1;
    };
    try {
      const { mocks } = makeFakeMocks({ empty: true });
      const menu = mountDebugMenu(mocks, { open: true, shortcut: false, container: container as any });
      const shadow = (container.children[0] as FakeNode).shadowRoot!;
      assert.equal(shadow.querySelector(".empty")?.textContent, "No operations in the manifests.");
      // Shortcut disabled: keydown does not toggle
      doc.dispatch("keydown", { altKey: true, shiftKey: true, key: "s", code: "KeyS", preventDefault() {} });
      assert.ok(shadow.querySelector(".panel"));
      menu.destroy();
      assert.equal(container.children.length, 0);
    } finally {
      (globalThis as any).document = prevDoc;
      (globalThis as any).requestAnimationFrame = prevRaf;
    }
  });
});
