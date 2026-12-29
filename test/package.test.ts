import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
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

// The workflows pin Node a second and third time (the CI matrix and the release job). They had
// drifted low once - engines.node said >=22.19.0 while releases ran on 24 - so a release could
// publish from a runtime the package never claimed to support, and nothing failed.
const workflowsDir = path.join(root, ".github", "workflows");

/** Literal `node-version:` values in a workflow: scalars, flow lists and block lists. */
function nodeVersionsIn(text: string): string[] {
  const found: string[] = [];
  const lines = text.split(/\r?\n/);
  const strip = (v: string) => v.trim().replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");

  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*(?:-\s+)?node-version:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const inline = strip(match[1]);
    if (inline === "") {
      // A block list: `node-version:` followed by `- ...` lines.
      for (let j = i + 1; j < lines.length && /^\s*-\s/.test(lines[j]); j++) {
        found.push(strip(lines[j].replace(/^\s*-\s*/, "")));
      }
    } else if (inline.startsWith("[")) {
      for (const value of inline.replace(/^\[|\]$/g, "").split(",")) found.push(strip(value));
    } else {
      found.push(inline);
    }
  }
  return found;
}

describe("GitHub workflow Node versions", () => {
  const floor = rangeFloor(pkg.engines.node);
  const files = readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file));
  let checked = 0;

  test("finds the workflow files", () => {
    assert.ok(files.length > 0, `no workflows found in ${workflowsDir}`);
  });

  for (const file of files) {
    // `${{ matrix.node-version }}` is not a version; the matrix entry it points at is checked.
    const versions = nodeVersionsIn(readFileSync(path.join(workflowsDir, file), "utf8")).filter(
      (value) => !value.includes("${{")
    );
    if (versions.length === 0) continue;
    checked++;

    test(`${file} runs Node ${floor[0]}.x, like engines.node`, () => {
      const unresolvable = versions.filter((value) => !/^\d/.test(value));
      assert.deepEqual(unresolvable, [], `${file} needs a literal node-version, not ${unresolvable.join(", ")}`);
      const wrong = versions.filter((value) => {
        const parsed = parseVersion(value); // 24.x and 24 both parse to 24.0.0
        return parsed[0] !== floor[0] || compare(parsed, floor) < 0;
      });
      assert.deepEqual(
        wrong,
        [],
        `${file} uses Node ${wrong.join(", ")} but engines.node is "${pkg.engines.node}" (floor ${format(floor)})`
      );
    });
  }

  test("checked at least one workflow node-version", () => {
    assert.ok(checked > 0, `no literal node-version entries found in ${workflowsDir}`);
  });
});

// What a consuming app installs and bundles. `npm test` builds dist first.
describe("published files", () => {
  const dist = path.join(root, "dist");

  test("no source or declaration maps are built", () => {
    const maps = (readdirSync(dist, { recursive: true }) as string[]).filter(file => file.endsWith(".map"));
    assert.deepEqual(maps, []);
  });

  for (const entry of ["msw", "debug-menu", "config"]) {
    for (const ext of [".mjs", ".js"]) {
      test(`${entry}${ext} pulls no Node or server code into a browser app`, () => {
        const seen = new Set<string>();
        const packages = new Set<string>();
        const visit = (file: string) => {
          if (seen.has(file)) return;
          seen.add(file);
          const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
          for (const [, id] of code.matchAll(/(?:^(?:import|export)\b[^'"\n]*|\brequire\(|\bimport\()\s*['"]([^'"]+)['"]/gm)) {
            if (id.startsWith(".")) visit(path.resolve(path.dirname(file), id));
            else packages.add(id);
          }
          assert.doesNotMatch(code, /\/api\/pull|node:/, file);
        };
        visit(path.join(dist, entry + ext));
        assert.deepEqual([...packages].filter(id => id !== "msw"), []);
      });
    }
  }
});
