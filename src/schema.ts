// Pragmatic JSON Schema subset validator.
// Shared by Tsumu `tool` type annotations and MCP `inputSchema` validation.
//
// Supported keywords: type (string or string[]), properties, required,
// additionalProperties (false or schema), items, enum, const, anyOf, oneOf
// (at least one branch), allOf, $ref (local "#/..." pointers), minimum,
// maximum, exclusiveMinimum, exclusiveMaximum, minLength, maxLength, pattern,
// minItems, maxItems. Unsupported keywords are ignored (permissive).

interface SchemaError {
  kind: "missing" | "type" | "enum" | "range";
  path: string;
  expected?: string;
  got?: string;
  detail?: string;
}

function typeMatches(expected: string, value: unknown): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (value === undefined) return "undefined";
  return typeof value;
}

function displayExpected(t: string): string {
  if (t === "boolean") return "boolean";
  return t;
}

function displayLiteral(v: unknown): string {
  try {
    const s = JSON.stringify(v);
    if (s === undefined) return String(v);
    return s.length > 40 ? s.slice(0, 37) + "..." : s;
  } catch {
    return String(v);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const ak = Object.keys(a as object);
    const bk = Object.keys(b as object);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual((a as any)[k], (b as any)[k]));
  }
  return false;
}

function resolveRef(root: unknown, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: any = root;
  for (const p of parts) {
    if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, p)) cur = cur[p];
    else return undefined;
  }
  return cur;
}

function joinPath(base: string, key: string): string {
  return base === "" ? key : `${base}.${key}`;
}

function idxPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

function unionError(
  branches: unknown[],
  value: unknown,
  path: string,
  root: unknown,
  depth: number,
): SchemaError {
  // Prefer a branch whose top-level type matches: reveals missing/nested errors.
  for (const b of branches) {
    if (b && typeof b === "object" && !Array.isArray(b)) {
      const s = b as Record<string, unknown>;
      const t = s.type;
      const matchesType =
        t === undefined ||
        (typeof t === "string" && typeMatches(t, value)) ||
        (Array.isArray(t) && t.some((tt) => typeof tt === "string" && typeMatches(tt, value)));
      if (matchesType) {
        const err = check(b, value, path, root, depth + 1);
        if (err) return err;
      }
    }
  }
  const expected: string[] = [];
  for (const b of branches) {
    if (b && typeof b === "object" && !Array.isArray(b)) {
      const t = (b as Record<string, unknown>).type;
      if (typeof t === "string") expected.push(displayExpected(t));
      else if (Array.isArray(t)) {
        for (const tt of t) if (typeof tt === "string") expected.push(displayExpected(tt));
      }
    }
  }
  const uniq = [...new Set(expected)];
  if (uniq.length > 0) {
    return { kind: "type", path, expected: uniq.join(" or "), got: describeType(value) };
  }
  return { kind: "type", path, expected: "a valid value", got: describeType(value) };
}

function check(
  schema: unknown,
  value: unknown,
  path: string,
  root: unknown,
  depth: number,
): SchemaError | null {
  if (depth > 30) return null;
  if (schema === true || schema === undefined || schema === null) return null;
  if (schema === false) {
    return { kind: "type", path, expected: "no value", got: describeType(value) };
  }
  if (typeof schema !== "object" || Array.isArray(schema)) return null;
  const s = schema as Record<string, unknown>;

  if (typeof s.$ref === "string") {
    const target = resolveRef(root, s.$ref);
    if (target !== undefined) {
      const err = check(target, value, path, root, depth + 1);
      if (err) return err;
    }
  }

  if (Array.isArray(s.allOf)) {
    for (const sub of s.allOf) {
      const err = check(sub, value, path, root, depth + 1);
      if (err) return err;
    }
  }

  if (Array.isArray(s.anyOf)) {
    const ok = s.anyOf.some((sub) => check(sub, value, path, root, depth + 1) === null);
    if (!ok) return unionError(s.anyOf, value, path, root, depth);
  }

  if (Array.isArray(s.oneOf)) {
    const ok = s.oneOf.some((sub) => check(sub, value, path, root, depth + 1) === null);
    if (!ok) return unionError(s.oneOf, value, path, root, depth);
  }

  if (s.type !== undefined) {
    const rawTypes = Array.isArray(s.type) ? s.type : typeof s.type === "string" ? [s.type] : [];
    const known = rawTypes
      .filter((t): t is string => typeof t === "string")
      .filter((t) => ["string", "number", "integer", "boolean", "null", "array", "object"].includes(t));
    if (known.length > 0 && !known.some((t) => typeMatches(t, value))) {
      return {
        kind: "type",
        path,
        expected: known.map(displayExpected).join(" or "),
        got: describeType(value),
      };
    }
  }

  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, value))) {
    return { kind: "enum", path, detail: s.enum.map(displayLiteral).join(", ") };
  }
  if ("const" in s && !deepEqual(s.const, value)) {
    return { kind: "enum", path, detail: displayLiteral(s.const) };
  }

  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) {
      return { kind: "range", path, detail: `must be >= ${s.minimum}` };
    }
    if (typeof s.maximum === "number" && value > s.maximum) {
      return { kind: "range", path, detail: `must be <= ${s.maximum}` };
    }
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) {
      return { kind: "range", path, detail: `must be > ${s.exclusiveMinimum}` };
    }
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) {
      return { kind: "range", path, detail: `must be < ${s.exclusiveMaximum}` };
    }
  }

  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) {
      return { kind: "range", path, detail: `must have at least ${s.minLength} characters` };
    }
    if (typeof s.maxLength === "number" && value.length > s.maxLength) {
      return { kind: "range", path, detail: `must have at most ${s.maxLength} characters` };
    }
    if (typeof s.pattern === "string") {
      try {
        if (!new RegExp(s.pattern).test(value)) {
          return { kind: "range", path, detail: `must match pattern ${s.pattern}` };
        }
      } catch {
        // invalid pattern in schema: ignore
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) {
      return { kind: "range", path, detail: `must have at least ${s.minItems} items` };
    }
    if (typeof s.maxItems === "number" && value.length > s.maxItems) {
      return { kind: "range", path, detail: `must have at most ${s.maxItems} items` };
    }
    if (s.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        let itemSchema: unknown;
        if (Array.isArray(s.items)) {
          if (i >= s.items.length) break;
          itemSchema = s.items[i];
        } else {
          itemSchema = s.items;
        }
        const err = check(itemSchema, value[i], idxPath(path, i), root, depth + 1);
        if (err) return err;
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(s.required)) {
      for (const req of s.required) {
        if (typeof req === "string" && !Object.prototype.hasOwnProperty.call(obj, req)) {
          return { kind: "missing", path: joinPath(path, req) };
        }
      }
    }
    const props =
      s.properties && typeof s.properties === "object" && !Array.isArray(s.properties)
        ? (s.properties as Record<string, unknown>)
        : null;
    if (props) {
      for (const [k, sub] of Object.entries(props)) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) {
          const err = check(sub, obj[k], joinPath(path, k), root, depth + 1);
          if (err) return err;
        }
      }
    }
    if (s.additionalProperties === false) {
      const allowed = new Set(props ? Object.keys(props) : []);
      for (const k of Object.keys(obj)) {
        if (!allowed.has(k)) {
          return { kind: "range", path: joinPath(path, k), detail: "is not an allowed argument" };
        }
      }
    } else if (s.additionalProperties && typeof s.additionalProperties === "object") {
      const allowed = new Set(props ? Object.keys(props) : []);
      for (const [k, v] of Object.entries(obj)) {
        if (!allowed.has(k)) {
          const err = check(s.additionalProperties, v, joinPath(path, k), root, depth + 1);
          if (err) return err;
        }
      }
    }
  }

  return null;
}

function formatError(err: SchemaError): string {
  if (err.kind === "missing") return `missing required argument '${err.path}'`;
  const label = err.path === "" ? "arguments" : `argument '${err.path}'`;
  if (err.kind === "type") return `${label} must be ${err.expected}, got ${err.got}`;
  if (err.kind === "enum") return `${label} must be one of ${err.detail}`;
  return `${label} ${err.detail}`;
}

/**
 * Validate a JSON object of tool arguments against a JSON Schema.
 * Returns a human-readable message for the first violation, or null if valid.
 */
export function validateToolArgumentsSchema(schema: unknown, args: unknown): string | null {
  const err = check(schema, args, "", schema, 0);
  return err === null ? null : formatError(err);
}
