import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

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
