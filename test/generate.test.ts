import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONTRACT_FILE, analyseSpecFile, checkChanges, findMockAggregate, generate, resolveTargets } from "../src/index";

const root = path.join(__dirname, "..");
const specs = path.join(root, "example_specs");
const next = path.join(root, "example_specs_next");

describe("orval generation with contract gating", () => {
  let tmp: string;
  let specDir: string;
  let out: string;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-gen-"));
    specDir = path.join(tmp, "specs");
    out = path.join(tmp, "api");
    await fs.mkdir(specDir);
    await fs.copyFile(path.join(specs, "petstore.yaml"), path.join(specDir, "petstore.yaml"));
    await fs.copyFile(path.join(specs, "orders.yaml"), path.join(specDir, "orders.yaml"));
  });

  test("first run generates client, models, MSW mocks, wrapper, snapshot and index", async () => {
    const result = await generate({ specs: specDir, output: out, silent: true });
    assert.deepEqual(result.generated.sort(), ["orders", "petstore"]);
    assert.equal(result.blocked, false);
    for (const file of ["petstore.ts", "petstore.msw.ts", "petstore.faker.ts", "swaggerizer.ts", CONTRACT_FILE, "model/index.ts"]) {
      assert.ok(existsSync(path.join(out, "petstore", file)), `${file} exists`);
    }
    const wrapper = await fs.readFile(path.join(out, "petstore", "swaggerizer.ts"), "utf8");
    assert.match(wrapper, /import \{ getPetstoreMock \} from "\.\/petstore\.msw";/);
    assert.match(wrapper, /export function createPetstoreMocks/);
    assert.match(wrapper, /from "swaggerizer\/msw"/);
    const index = await fs.readFile(path.join(out, "index.ts"), "utf8");
    assert.match(index, /export \* as petstore from "\.\/petstore\/petstore";/);
    assert.match(index, /export function createMocks/);
    const client = await fs.readFile(path.join(out, "petstore", "petstore.ts"), "utf8");
    assert.match(client, /export const listPets = async/);
  });

  test("findMockAggregate finds orval's handler list", () => {
    assert.equal(findMockAggregate("export const getPetstoreMock = () => [\n  a(),\n]"), "getPetstoreMock");
    assert.equal(findMockAggregate("export const getListPetsMockHandler = (x) => http.get()"), undefined);
  });

  test("breaking changes block regeneration unless confirmed", async () => {
    await fs.copyFile(path.join(next, "petstore.yaml"), path.join(specDir, "petstore.yaml"));
    const snapshotFile = path.join(out, "petstore", CONTRACT_FILE);
    const before = await fs.readFile(snapshotFile, "utf8");

    const { reports } = await checkChanges(specDir, out);
    const petstore = reports.find(r => r.specId === "petstore")!;
    assert.ok(petstore.counts.breaking > 0);
    assert.deepEqual(petstore.removed, ["DELETE /pets/{petId}"]);

    const blocked = await generate({ specs: specDir, output: out, silent: true });
    assert.equal(blocked.skipped, true);
    assert.equal(blocked.blocked, true);
    assert.equal(await fs.readFile(snapshotFile, "utf8"), before, "nothing written");

    let asked = 0;
    const declined = await generate({ specs: specDir, output: out, silent: true, confirm: async () => (asked++, false) });
    assert.equal(asked, 1);
    assert.equal(declined.skipped, true);

    const checkOnly = await generate({ specs: specDir, output: out, silent: true, check: true, yes: true });
    assert.equal(checkOnly.skipped, true, "check mode never writes");

    const accepted = await generate({ specs: specDir, output: out, silent: true, confirm: async () => true });
    assert.equal(accepted.skipped, false);
    const snapshot = JSON.parse(await fs.readFile(snapshotFile, "utf8"));
    assert.equal(snapshot.version, "1.1.0");
    assert.ok(snapshot.operations["GET /owners"]);
    assert.equal((await checkChanges(specDir, out)).reports.every(r => r.changes.length === 0), true);
  });

  test("naming one spec file diffs just that spec, not the others as removed", async () => {
    const { reports } = await checkChanges(path.join(specDir, "petstore.yaml"), out);
    assert.deepEqual(reports.map(r => r.specId), ["petstore"]);
    assert.equal(reports.some(r => /spec file removed/.test(r.title ?? "")), false);
  });

  test("generating one spec file leaves the other specs' snapshots and index entries alone", async () => {
    const ordersSnapshot = path.join(out, "orders", CONTRACT_FILE);
    const before = await fs.readFile(ordersSnapshot, "utf8");
    const result = await generate({ specs: path.join(specDir, "petstore.yaml"), output: out, silent: true, yes: true, mock: false });
    assert.deepEqual(result.generated, ["petstore"]);
    assert.equal(await fs.readFile(ordersSnapshot, "utf8"), before, "orders snapshot untouched");
    const index = await fs.readFile(path.join(out, "index.ts"), "utf8");
    assert.match(index, /export \* as orders from "\.\/orders\/orders";/);
    assert.match(index, /export \* as petstore from "\.\/petstore\/petstore";/);
    assert.match(index, /manifests = \[ordersManifest, petstoreManifest\]/, "index keeps its order");
    assert.equal((await checkChanges(specDir, out)).reports.some(r => r.specId === "orders" && r.changes.length > 0), false);
  });

  test("removing a spec file is reported as breaking, then acknowledged after generation", async () => {
    await fs.rm(path.join(specDir, "orders.yaml"));
    const { reports } = await checkChanges(specDir, out);
    const orders = reports.find(r => r.specId === "orders")!;
    assert.match(orders.title!, /spec file removed/);
    assert.deepEqual(orders.removed.sort(), ["GET /orders", "GET /orders/{orderId}"]);
    await generate({ specs: specDir, output: out, silent: true, yes: true });
    assert.equal((await checkChanges(specDir, out)).reports.some(r => r.specId === "orders"), false);
    assert.doesNotMatch(await fs.readFile(path.join(out, "index.ts"), "utf8"), /orders/);
  });

  test("scenarios saved by the server are embedded as mock defaults", async () => {
    const stateFile = path.join(tmp, "state.json");
    await fs.writeFile(stateFile, JSON.stringify({ scenarios: { "get:/pets": { code: "500" }, "get:/unrelated": { code: "200" } } }));
    await generate({ specs: specDir, output: out, silent: true, yes: true, stateFile, mock: false });
    const wrapper = await fs.readFile(path.join(out, "petstore", "swaggerizer.ts"), "utf8");
    assert.match(wrapper, /"scenarios": \{\s*"get:\/pets": \{\s*"code": "500"/);
    assert.doesNotMatch(wrapper, /get:\/unrelated/);
    assert.match(wrapper, /export const fallbackHandlers = \(\) => \[\];/, "no orval mocks with --no-mock");
  });
});

describe("orval failures", () => {
  test("a spec orval cannot generate fails without advancing its snapshot, wrapper or the index", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-gen-fail-"));
    const out = path.join(tmp, "api");
    const petstore = path.join(tmp, "petstore.yaml");
    const orders = path.join(tmp, "orders.yaml");
    await fs.copyFile(path.join(specs, "petstore.yaml"), petstore);
    await fs.copyFile(path.join(specs, "orders.yaml"), orders);

    const first = await generate({ config: { specs: { petstore: { file: petstore } } }, output: out, silent: true });
    assert.deepEqual(first.failed, []);
    const snapshotFile = path.join(out, "petstore", CONTRACT_FILE);
    const wrapperFile = path.join(out, "petstore", "swaggerizer.ts");
    const indexFile = path.join(out, "index.ts");
    const [snapshot, wrapper, index] = await Promise.all([snapshotFile, wrapperFile, indexFile].map(f => fs.readFile(f, "utf8")));

    // The spec changes and orval is pointed at a mutator that doesn't exist: orval logs the
    // error and resolves, so this must be caught rather than reported as "Done".
    await fs.copyFile(path.join(next, "petstore.yaml"), petstore);
    const mutator = { path: path.join(tmp, "does-not-exist.ts"), name: "request" };
    const result = await generate({
      config: { specs: { petstore: { file: petstore, orval: { override: { mutator } } }, orders: { file: orders } } },
      output: out,
      silent: true,
      yes: true
    });

    assert.equal(result.skipped, false);
    assert.deepEqual(result.failed.map(f => f.id), ["petstore"]);
    assert.match(result.failed[0].error, /does-not-exist\.ts/);
    assert.deepEqual(result.generated, ["orders"], "the other specs still generate");
    assert.ok(existsSync(path.join(out, "orders", "orders.ts")));
    assert.equal(await fs.readFile(snapshotFile, "utf8"), snapshot, "snapshot not advanced");
    assert.equal(await fs.readFile(wrapperFile, "utf8"), wrapper, "wrapper not rewritten");
    assert.equal(await fs.readFile(indexFile, "utf8"), index, "index not rewritten");
    const { reports } = await checkChanges(petstore, out);
    assert.ok(reports.find(r => r.specId === "petstore")!.counts.breaking > 0, "the change is still reported by diff");
  });
});

describe("spec ids from --folder and the config", () => {
  let tmp: string;
  const emptySpec = 'openapi: 3.0.3\ninfo: { title: Pets, version: "2.0.0" }\npaths: {}\n';

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-ids-"));
    for (const dir of ["specs", "next", "a", "b"]) await fs.mkdir(path.join(tmp, dir));
    await fs.copyFile(path.join(specs, "petstore.yaml"), path.join(tmp, "specs", "pets.yaml"));
    await fs.copyFile(path.join(specs, "petstore.yaml"), path.join(tmp, "a", "pets.yaml"));
    await fs.copyFile(path.join(specs, "petstore.yaml"), path.join(tmp, "b", "pets.yaml"));
    await fs.writeFile(path.join(tmp, "next", "pets.yaml"), emptySpec);
  });

  test("a --folder file replaces the config spec with the same id and keeps its settings", async () => {
    const settings = { file: path.join(tmp, "specs", "pets.yaml"), output: path.join(tmp, "custom"), headers: { "X-Team": "pets" } };
    const targets = await resolveTargets(path.join(tmp, "next", "pets.yaml"), { specs: { pets: settings } });
    assert.equal(targets.length, 1);
    assert.equal(targets[0].id, "pets");
    assert.equal(targets[0].input, path.join(tmp, "next", "pets.yaml"));
    assert.equal(targets[0].config, settings);
  });

  test("a --folder file stands in for a config spec whose file is missing", async () => {
    const targets = await resolveTargets(path.join(tmp, "next", "pets.yaml"), { specs: { pets: { file: path.join(tmp, "missing.yaml") } } });
    assert.deepEqual(targets.map(t => [t.id, t.input]), [["pets", path.join(tmp, "next", "pets.yaml")]]);
  });

  test("diff --folder reports the overriding file's changes, not the config's file", async () => {
    const out = path.join(tmp, "api");
    const config = { specs: { pets: { file: path.join(tmp, "specs", "pets.yaml") } } };
    const baseline = await analyseSpecFile(config.specs.pets.file, "pets");
    await fs.mkdir(path.join(out, "pets"), { recursive: true });
    await fs.writeFile(path.join(out, "pets", CONTRACT_FILE), JSON.stringify(baseline.contract));
    assert.equal((await checkChanges(undefined, out, config)).reports[0].changes.length, 0);

    const { reports } = await checkChanges(path.join(tmp, "next", "pets.yaml"), out, config);
    assert.equal(reports.length, 1);
    assert.ok(reports[0].counts.breaking > 0);
    assert.ok(reports[0].changes.some(c => c.kind === "operation-removed"));
  });

  test("two files with the same id are an error, not a silent drop", async () => {
    await assert.rejects(
      resolveTargets([path.join(tmp, "a", "pets.yaml"), path.join(tmp, "b", "pets.yaml")]),
      /share an id[\s\S]*pets: .*a[\\/]pets\.yaml, .*b[\\/]pets\.yaml[\s\S]*swaggerizer\.config\.ts/
    );
  });

  test("two URLs with the same id are an error", async () => {
    await assert.rejects(
      resolveTargets(["http://a.example/v3/api-docs", "http://b.example/v3/api-docs"]),
      /api-docs: http:\/\/a\.example\/v3\/api-docs, http:\/\/b\.example\/v3\/api-docs/
    );
  });
});

describe("per-spec output nested inside the root output (#11)", () => {
  test("is matched to its snapshot by specId, not reported as a removed spec", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-nested-"));
    const out = path.join(tmp, "api");
    const pets = path.join(out, "pets");
    const config = { output: out, specs: { petstore: { file: path.join(specs, "petstore.yaml"), output: pets } } };

    const first = await generate({ config, silent: true, yes: true });
    assert.deepEqual(first.generated, ["petstore"]);
    assert.ok(existsSync(path.join(pets, CONTRACT_FILE)));
    assert.equal(existsSync(path.join(out, "petstore")), false, "nothing written under the spec id");

    const { reports } = await checkChanges(undefined, undefined, config);
    assert.deepEqual(reports.map(r => r.specId), ["petstore"]);
    assert.equal(reports[0].changes.length, 0);
    assert.doesNotMatch(reports[0].title ?? "", /spec file removed/);

    const again = await generate({ config, silent: true });
    assert.equal(again.skipped, false);
    assert.equal(again.blocked, false);
  });

  test("a real orphan in a renamed folder is marked removed in its own folder", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "swaggerizer-nested-"));
    const out = path.join(tmp, "api");
    const both = {
      output: out,
      specs: {
        petstore: { file: path.join(specs, "petstore.yaml"), output: path.join(out, "pets") },
        orders: { file: path.join(specs, "orders.yaml"), output: path.join(out, "shop") }
      }
    };
    await generate({ config: both, silent: true, yes: true });

    const petsOnly = { output: out, specs: { petstore: both.specs.petstore } };
    const { reports } = await checkChanges(undefined, undefined, petsOnly);
    const orders = reports.find(r => r.specId === "orders")!;
    assert.match(orders.title!, /spec file removed/);

    await generate({ config: petsOnly, silent: true, yes: true });
    const snapshot = JSON.parse(await fs.readFile(path.join(out, "shop", CONTRACT_FILE), "utf8"));
    assert.deepEqual(snapshot.operations, {});
    assert.ok(snapshot.removedAt);
    assert.equal(existsSync(path.join(out, "orders")), false);
    assert.equal((await checkChanges(undefined, undefined, petsOnly)).reports.some(r => r.specId === "orders"), false);
  });
});
