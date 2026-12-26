/*
 * `include` / `exclude`: trims a bundled OpenAPI 3 or Swagger 2 document to some of its operations
 * and drops the components only the removed ones used.
 */
import { operationKey } from "./scenario";
import { HTTP_METHODS, type HttpMethod } from "./types";

export interface OperationFilter {
  /** Keep only these operations: operationIds or `"METHOD /route"`. */
  include?: string[];
  /** Drop these operations (applied after `include`). */
  exclude?: string[];
}

export interface RemovedOperation {
  method: HttpMethod;
  route: string;
  operationId?: string;
}

export interface FilterResult {
  doc: any;
  /** Operations the document no longer has, including ones `pull` trimmed from the file earlier. */
  removed: RemovedOperation[];
  warnings: string[];
}

/** Written into a spec file by `pull`, so later loads still know what was trimmed from it. */
export const REMOVED_EXTENSION = "x-swaggerizer-removed";

/** Component maps pruned to what is still referenced. Security schemes are used by name, so they stay. */
const COMPONENT_SECTIONS = ["schemas", "responses", "parameters", "examples", "requestBodies", "headers", "links", "callbacks", "pathItems"];
const SWAGGER2_SECTIONS = ["definitions", "parameters", "responses"];

export function hasFilter(filter: OperationFilter | undefined): boolean {
  return filter?.include !== undefined || filter?.exclude !== undefined;
}

const isObject = (value: unknown): value is Record<string, any> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const encodeSegment = (segment: string) => encodeURIComponent(segment.replace(/~/g, "~0").replace(/\//g, "~1"));

function pointerSegments(ref: string): string[] {
  return ref
    .slice(2)
    .split("/")
    .map(segment => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        // a literal % in a name
      }
      return decoded.replace(/~1/g, "/").replace(/~0/g, "~");
    });
}

const toPointer = (segments: string[]) => "#/" + segments.map(encodeSegment).join("/");

function resolve(root: any, segments: string[]): any {
  let node = root;
  for (const segment of segments) {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, segment)) return undefined;
    node = (node as any)[segment];
  }
  return node;
}

function matches(key: string, op: RemovedOperation): boolean {
  return op.operationId === key || `${op.method.toUpperCase()} ${op.route}` === key || operationKey(op.method, op.route) === key;
}

function checkList(name: string, list: unknown): string[] | undefined {
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.some(entry => typeof entry !== "string")) {
    throw new Error(`\`${name}\` must be a list of operationIds or "METHOD /route".`);
  }
  return list;
}

export function filterDocument(original: any, filter: OperationFilter): FilterResult {
  const include = checkList("include", filter.include);
  const exclude = checkList("exclude", filter.exclude);
  const doc = structuredClone(original);
  const paths: Record<string, any> = isObject(doc.paths) ? doc.paths : {};
  const trimmed: RemovedOperation[] = Array.isArray(doc[REMOVED_EXTENSION]) ? doc[REMOVED_EXTENSION] : [];

  const present: RemovedOperation[] = [];
  const removed: RemovedOperation[] = [];
  const keptPaths: Record<string, any> = {};
  for (const [route, rawItem] of Object.entries<any>(paths)) {
    let item = rawItem;
    // A path item behind a $ref has to be copied in, or trimming it would change the shared one.
    if (isObject(item) && typeof item.$ref === "string" && item.$ref.startsWith("#/")) {
      const { $ref, ...siblings } = item;
      item = { ...structuredClone(resolve(original, pointerSegments($ref)) ?? {}), ...siblings };
    }
    if (!isObject(item)) {
      keptPaths[route] = item;
      continue;
    }
    const copy: Record<string, any> = { ...item };
    let operations = 0;
    let kept = 0;
    for (const method of HTTP_METHODS) {
      if (!isObject(copy[method])) continue;
      operations++;
      const operationId = typeof copy[method].operationId === "string" ? copy[method].operationId : undefined;
      const op: RemovedOperation = { method, route, ...(operationId ? { operationId } : {}) };
      present.push(op);
      const wanted = (!include || include.some(key => matches(key, op))) && !exclude?.some(key => matches(key, op));
      if (wanted) kept++;
      else {
        removed.push(op);
        delete copy[method];
      }
    }
    if (kept > 0 || operations === 0) keptPaths[route] = copy;
  }
  doc.paths = keptPaths;

  const gone = trimmed.filter(t => !present.some(p => p.method === t.method && p.route === t.route));
  const warnings: string[] = [];
  for (const [name, list] of [["include", include], ["exclude", exclude]] as const) {
    for (const key of list ?? []) {
      if (present.some(op => matches(key, op))) continue;
      if (!gone.some(op => matches(key, op))) warnings.push(`${name} entry '${key}' matches no operation`);
      else if (name === "include") {
        warnings.push(`include entry '${key}' matches no operation in this file (it was trimmed: run \`swaggerizer pull\`)`);
      }
    }
  }
  delete doc[REMOVED_EXTENSION];

  prune(doc, original);
  return { doc, removed: [...removed, ...gone], warnings };
}

/**
 * Follows every $ref still reachable from `doc`. A ref into a removed operation (bundling can put a
 * shared schema there) is replaced by a copy of its target; unreferenced components are deleted.
 */
function prune(doc: any, original: any) {
  const swagger2 = typeof doc.swagger === "string";
  const sections = swagger2
    ? SWAGGER2_SECTIONS.map(name => [name])
    : COMPONENT_SECTIONS.map(name => ["components", name]);
  const componentDepth = swagger2 ? 2 : 3;
  const componentOf = (segments: string[]) =>
    segments.length >= componentDepth && sections.some(s => s.every((part, i) => segments[i] === part))
      ? segments.slice(0, componentDepth)
      : undefined;

  const schemaPath = swagger2 ? ["definitions"] : ["components", "schemas"];
  const schemas: Record<string, any> = resolve(doc, schemaPath) ?? {};
  const reached = new Set<string>();
  const queue: string[][] = [];
  /** Targets copied out of removed operations, by their old pointer. */
  const moved = new Map<string, string>();

  function reach(segments: string[]) {
    const key = toPointer(segments);
    if (reached.has(key)) return;
    reached.add(key);
    queue.push(segments);
  }

  function follow(node: any, at: string[]) {
    if (Array.isArray(node)) {
      node.forEach((child, i) => follow(child, [...at, String(i)]));
      return;
    }
    if (!isObject(node)) return;

    if (typeof node.$ref === "string" && node.$ref.startsWith("#/")) {
      const segments = pointerSegments(node.$ref);
      const component = componentOf(segments);
      if (component) reach(component);
      else if (resolve(doc, segments) === undefined) {
        const target = resolve(original, segments);
        if (target !== undefined) {
          const old = toPointer(segments);
          const known = [...moved].find(([from]) => old === from || old.startsWith(from + "/"));
          if (known) node.$ref = known[1] + old.slice(known[0].length);
          else {
            moved.set(old, toPointer(at));
            delete node.$ref;
            Object.assign(node, structuredClone(target));
            follow(node, at);
            return;
          }
        }
      }
    }

    // Discriminator mappings name schemas without a $ref key.
    if (isObject(node.discriminator?.mapping)) {
      for (const value of Object.values<any>(node.discriminator.mapping)) {
        if (typeof value !== "string") continue;
        if (value.startsWith("#/")) {
          const component = componentOf(pointerSegments(value));
          if (component) reach(component);
        } else if (Object.hasOwn(schemas, value)) reach([...schemaPath, value]);
      }
    }

    for (const [name, child] of Object.entries(node)) follow(child, [...at, name]);
  }

  for (const [name, value] of Object.entries(doc)) {
    if (name === "components" || (swagger2 && SWAGGER2_SECTIONS.includes(name))) continue;
    follow(value, [name]);
  }

  while (queue.length) {
    const segments = queue.shift()!;
    const node = resolve(doc, segments);
    follow(node, segments);
    // Subtypes of a discriminated base are only linked from their side, through allOf.
    if (node?.discriminator && segments.slice(0, -1).join("/") === schemaPath.join("/")) {
      const base = toPointer(segments);
      for (const [name, schema] of Object.entries<any>(schemas)) {
        const extendsBase = schema?.allOf?.some?.(
          (part: any) => typeof part?.$ref === "string" && part.$ref.startsWith("#/") && toPointer(pointerSegments(part.$ref)) === base
        );
        if (extendsBase) reach([...schemaPath, name]);
      }
    }
  }

  for (const section of sections) {
    const map = resolve(doc, section);
    if (!isObject(map)) continue;
    for (const name of Object.keys(map)) if (!reached.has(toPointer([...section, name]))) delete map[name];
    if (Object.keys(map).length === 0) delete resolve(doc, section.slice(0, -1))[section[section.length - 1]];
  }
}
