import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Guards against the declared support ranges in package.json drifting below
// what the dependencies actually need (issue #7).

type Version = [number, number, number];

const root = path.join(__dirname, "..");

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, "utf8"));
}

function parseVersion(raw: string): Version {
  const parts = raw.replace(/^v/, "").split(/[-+]/)[0].split(".");
  const num = (p: string | undefined) => (p === undefined || /^[x*]$/i.test(p) ? 0 : Number(p));
  const version: Version = [num(parts[0]), num(parts[1]), num(parts[2])];
  assert.ok(version.every(Number.isFinite), `cannot parse version "${raw}"`);
  return version;
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

const format = (v: Version) => v.join(".");

/** Lowest version a semver range can match (enough for engines/peer ranges). */
function rangeFloor(range: string): Version {
  const floors = range.split("||").map((alternative) => {
    const text = alternative.trim();
    const hyphen = /^(\S+)\s+-\s+\S+$/.exec(text);
    if (hyphen) return parseVersion(hyphen[1]);
    const lowerBounds = text
      .split(/\s+/)
      .filter((c) => c !== "" && !c.startsWith("<") && c !== "*")
      .map((c) => parseVersion(c.replace(/^(>=|>|\^|~|=)/, "")));
    return lowerBounds.reduce((max, v) => (compare(v, max) > 0 ? v : max), [0, 0, 0] as Version);
  });
  return floors.reduce((min, v) => (compare(v, min) < 0 ? v : min));
}

describe("package.json support ranges", () => {
  const pkg = readJson(path.join(root, "package.json"));

  test("rangeFloor reads common range shapes", () => {
    assert.equal(format(rangeFloor(">=22.19.0")), "22.19.0");
    assert.equal(format(rangeFloor("^20.19.0 || ^22.12.0 || >=23")), "20.19.0");
    assert.equal(format(rangeFloor(">=18 <21")), "18.0.0");
    assert.equal(format(rangeFloor("14.x - 16")), "14.0.0");
    assert.equal(format(rangeFloor("*")), "0.0.0");
  });

  test("engines.node is at least every runtime dependency's engines.node", () => {
    const ours = rangeFloor(pkg.engines.node);
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})];
    const tooLow: string[] = [];
    for (const name of names) {
      let dep: any;
      try {
        dep = readJson(path.join(root, "node_modules", name, "package.json"));
      } catch {
        // An optional peer that isn't installed has nothing to check.
        if (pkg.peerDependenciesMeta?.[name]?.optional) continue;
        throw new Error(`${name} is not installed; run npm ci`);
      }
      const needed = dep.engines?.node;
      if (!needed) continue;
      const theirs = rangeFloor(needed);
      if (compare(ours, theirs) < 0) {
        tooLow.push(`${name}@${dep.version} needs node ${needed}`);
      }
    }
    assert.deepEqual(tooLow, [], `engines.node "${pkg.engines.node}" is below what dependencies require`);
  });

  test("msw peer range starts at 2.2.0, where getResponse was added", () => {
    const floor = rangeFloor(pkg.peerDependencies.msw);
    assert.ok(compare(floor, [2, 2, 0]) >= 0, `msw peer range "${pkg.peerDependencies.msw}" allows ${format(floor)}`);
  });

  test("package-lock.json root metadata matches package.json", () => {
    const lockRoot = readJson(path.join(root, "package-lock.json")).packages[""];
    assert.deepEqual(lockRoot.engines, pkg.engines);
    assert.deepEqual(lockRoot.peerDependencies, pkg.peerDependencies);
  });
});

// The supported Node version is declared in package.json and pinned again in every workflow
// (issue #52). An engines bump that left a matrix entry or a release job behind used to fail
// nothing.

/** Every `node-version:` value a workflow pins: a one-line matrix list or a single version. */
function workflowNodeVersions(file: string): string[] {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const versions: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const match = /^\s*node-version:\s*(.+)$/.exec(lines[index]);
    if (!match) continue;
    let value = match[1].replace(/\s+#.*$/, "").trim();
    if (value.startsWith("[")) {
      while (!value.includes("]") && index + 1 < lines.length) value += ` ${lines[++index].trim()}`;
      value = value.replace(/^\[/, "").replace(/\].*$/, "");
    }
    for (const entry of value.split(",")) {
      const version = entry.trim().replace(/^['"]|['"]$/g, "");
      // `node-version: ${{ matrix.node-version }}` refers to the list, not to a version.
      if (version !== "" && !version.includes("$")) versions.push(version);
    }
  }
  return versions;
}

/**
 * True when a workflow pin can satisfy the engines floor: `24` and `24.x` mean the latest 24.x, so
 * they cover any floor inside 24; `24.1` does not cover `24.10`.
 */
function pinSatisfiesFloor(pin: string, floor: Version): boolean {
  const parts = pin.replace(/^v/, "").split(".");
  const major = Number(parts[0]);
  assert.ok(Number.isFinite(major), `cannot read a Node version from "${pin}"`);
  if (major !== floor[0]) return major > floor[0];
  const minor = parts[1];
  if (minor === undefined || /^[x*]$/i.test(minor)) return true;
  if (Number(minor) !== floor[1]) return Number(minor) > floor[1];
  const patch = parts[2];
  if (patch === undefined || /^[x*]$/i.test(patch)) return true;
  return Number(patch) >= floor[2];
}

describe("Node versions in the workflows", () => {
  const pkg = readJson(path.join(root, "package.json"));
  const workflows = path.join(root, ".github", "workflows");
  const files = readdirSync(workflows)
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => path.join(workflows, file));
  const engines = rangeFloor(pkg.engines.node);

  test("every workflow pins the Node version it runs on", () => {
    for (const file of files) {
      assert.ok(workflowNodeVersions(file).length > 0, `${path.basename(file)} declares no node-version`);
    }
  });

  test("every workflow node-version satisfies engines.node", () => {
    const inconsistent: string[] = [];
    for (const file of files) {
      for (const pin of workflowNodeVersions(file)) {
        if (!pinSatisfiesFloor(pin, engines)) inconsistent.push(`${path.basename(file)}: ${pin}`);
      }
    }
    assert.deepEqual(
      inconsistent,
      [],
      `engines.node is "${pkg.engines.node}", which these workflow pins are below`
    );
  });

  test("the engines floor is one of the versions a workflow actually runs", () => {
    const majors = files.flatMap((file) => workflowNodeVersions(file)).map((pin) => Number(pin.split(".")[0]));
    assert.ok(majors.includes(engines[0]), `no workflow tests Node ${engines[0]}, the engines floor`);
  });
});

// TypeScript projects on `"moduleResolution": "node"` (node10) ignore `exports`,
// so every typed subpath entry needs a matching `typesVersions` mapping or
// `import "swaggerizer/<subpath>"` fails with TS2307 (issue #8).
const pkg = JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));

const normalise = (p: string) => p.replace(/^\.\//, "");

describe("package.json typesVersions", () => {
  const exportsMap: Record<string, unknown> = pkg.exports ?? {};
  const typedSubpaths = Object.entries(exportsMap).filter(
    ([key, value]) =>
      key !== "." && value !== null && typeof value === "object" && typeof (value as any).types === "string"
  ) as [string, { types: string }][];

  test("has at least one typed subpath export", () => {
    assert.ok(typedSubpaths.length > 0);
  });

  for (const [key, value] of typedSubpaths) {
    const subpath = key.replace(/^\.\//, "");
    test(`maps "${subpath}" to the same declaration file as exports["${key}"].types`, () => {
      const mapped: unknown = pkg.typesVersions?.["*"]?.[subpath];
      assert.ok(Array.isArray(mapped) && mapped.length > 0, `typesVersions["*"]["${subpath}"] is missing`);
      assert.equal(normalise(mapped[0] as string), normalise(value.types));
    });
  }
});
