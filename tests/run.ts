// Test suite for Tsumu. Run with: node tests/run.ts

import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Interpreter } from "../src/interpreter.ts";
import {
  LumiRuntimeError,
  LumiSyntaxError,
  formatRuntimeError,
  formatSyntaxError,
} from "../src/errors.ts";
import type { LumiValue } from "../src/values.ts";
import { parseProgram } from "../src/parser.ts";
import { Capabilities } from "../src/capabilities.ts";
import type { CapabilityPolicy } from "../src/capabilities.ts";
import type { ToolPolicyOptions } from "../src/interpreter.ts";
import type { ToolEvent } from "../src/values.ts";
import {
  FlagError,
  baseToolPolicy,
  capabilityPolicyFromOptions,
  defaultCliOptions,
  parseLeadingFlags,
} from "../src/cli-options.ts";
import {
  MCP_MAX_RESULT_CHARS,
  MCP_RESULT_TRUNCATED_SUFFIX,
  extractMcpResult,
  loadMcpServerFile,
  mcpExposedName,
  parseMcpServers,
  McpError,
} from "../src/mcp.ts";
import type { McpServerConfig } from "../src/mcp.ts";
import { validateToolArgumentsSchema } from "../src/schema.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ------------------------------------------------------------------ harness

interface TestCase {
  name: string;
  fn: () => void | Promise<void>;
}
const tests: TestCase[] = [];
function test(name: string, fn: () => void | Promise<void>): void {
  tests.push({ name, fn });
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function assertEqual(actual: unknown, expected: unknown, label = "value"): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}:\n    expected: ${e}\n    actual:   ${a}`);
}

interface RunCapture {
  value: LumiValue;
  output: string;
  interp: Interpreter;
}

interface RunOpts {
  filename?: string;
  argv?: string[];
  caps?: Partial<CapabilityPolicy>;
  cwd?: string;
  toolPolicy?: ToolPolicyOptions;
  mcpServers?: Record<string, McpServerConfig>;
}

async function run(source: string, opts: RunOpts = {}): Promise<RunCapture> {
  let out = "";
  const interp = new Interpreter({
    output: (t) => {
      out += t;
    },
    argv: opts.argv ?? [],
    caps: opts.caps,
    cwd: opts.cwd,
    toolPolicy: opts.toolPolicy,
    mcpServers: opts.mcpServers,
  });
  try {
    const value = await interp.run(source, opts.filename ?? "test.tsumu");
    return { value, output: out, interp };
  } finally {
    interp.dispose();
  }
}

async function expectOut(source: string, expected: string, opts: RunOpts = {}): Promise<void> {
  const r = await run(source, opts);
  assertEqual(r.output, expected, "program output");
}

async function expectRuntimeError(source: string, opts: RunOpts = {}): Promise<LumiRuntimeError> {
  const interp = new Interpreter({
    output: () => {},
    argv: opts.argv ?? [],
    caps: opts.caps,
    cwd: opts.cwd,
    toolPolicy: opts.toolPolicy,
    mcpServers: opts.mcpServers,
  });
  try {
    await interp.run(source, opts.filename ?? "test.tsumu");
  } catch (e) {
    if (e instanceof LumiRuntimeError) return e;
    throw e;
  } finally {
    interp.dispose();
  }
  throw new Error("Expected a runtime error, but the program succeeded.");
}

async function expectSyntaxError(source: string, opts: RunOpts = {}): Promise<LumiSyntaxError> {
  const interp = new Interpreter({ output: () => {} });
  try {
    await interp.run(source, opts.filename ?? "test.tsumu");
  } catch (e) {
    if (e instanceof LumiSyntaxError) return e;
    throw e;
  }
  throw new Error("Expected a syntax error, but the program succeeded.");
}

// -------------------------------------------------------------- mock server

interface MockReply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: any;
}

async function withServer(
  handler: (req: CapturedRequest, index: number) => MockReply | Promise<MockReply>,
  fn: (baseUrl: string, requests: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const requests: CapturedRequest[] = [];
  const serverErrors: unknown[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", async () => {
      let parsed: any = null;
      try {
        parsed = raw === "" ? null : JSON.parse(raw);
      } catch {
        parsed = null;
      }
      const captured: CapturedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        text: raw,
        json: parsed,
      };
      requests.push(captured);
      try {
        const reply = await handler(captured, requests.length - 1);
        const status = reply.status ?? 200;
        const headers: Record<string, string> = { ...(reply.headers ?? {}) };
        let payload: string;
        if (reply.text !== undefined) {
          payload = reply.text;
          headers["content-type"] = headers["content-type"] ?? "text/plain; charset=utf-8";
        } else {
          payload = JSON.stringify(reply.json ?? {});
          headers["content-type"] = headers["content-type"] ?? "application/json";
        }
        res.writeHead(status, headers);
        res.end(payload);
      } catch (e) {
        serverErrors.push(e);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "mock handler error: " + (e instanceof Error ? e.message : String(e)) },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (serverErrors.length > 0) throw serverErrors[0];
}

// ------------------------------------------------------------------- tests

test("arithmetic and precedence", async () => {
  await expectOut(
    `print(2 + 3 * 4)
print((2 + 3) * 4)
print(10 - 3 - 2)
print(2 ** 3 ** 2)
print(-2 ** 2)
print(7 / 2)
print(7 % 3)
print(-7 % 3)
print(2 ** -1)
print(1_000_000, 0x1F, 1e3, 1.5e-2)
print(0.1 + 0.2)
`,
    "14\n20\n5\n512\n-4\n3.5\n1\n2\n0.5\n1000000 31 1000 0.015\n0.30000000000000004\n",
  );
});

test("string interpolation and escapes", async () => {
  await expectOut(
    `let name = "世界"
print("Hello, {name}! {1 + 2} {'x'}")
print("a\\tb\\nc")
print('single {not interpolated} \\' quote')
print("escaped \\{braces\\}")
print("""line1
line2 {name}""")
print("nested {"inner {1 + 1}"} end")
print("obj { {a: 1}.a }")
print("\\u0041\\u{1F600}")
`,
    "Hello, 世界! 3 x\na\tb\nc\nsingle {not interpolated} ' quote\nescaped {braces}\nline1\nline2 世界\nnested inner 2 end\nobj 1\nA😀\n",
  );
});

test("comments", async () => {
  await expectOut(
    `// line comment
let x = 1 # hash comment
/* block
comment */ let y = 2
print(x + y) // trailing
`,
    "3\n",
  );
});

test("truthiness and logic", async () => {
  await expectOut(
    `print(0 or 5)
print(null or 5)
print(false or 5)
print("" and 3)
print(false and (1 / 0))
print(null ?? "fallback")
print(false ?? "kept")
print(null ?? null ?? "x")
print(not null)
print(!0)
print(true and 1 == 1 or false)
`,
    "0\n5\n5\n3\nfalse\nfallback\nfalse\nx\ntrue\nfalse\ntrue\n",
  );
});

test("types, equality, membership", async () => {
  await expectOut(
    `print([1, [2, 3]] == [1, [2, 3]])
print({a: 1, b: 2} == {b: 2, a: 1})
print(1 == "1")
print(2 in [1, 2, 3], "ell" in "hello", "a" in {a: 1}, 3 in {a: 1})
print(type(null), type(true), type(1), type("s"), type([]), type({}), type(print))
print(0 == false, null == false)
`,
    'true\ntrue\nfalse\ntrue true true false\nnull bool number string list map function\nfalse false\n',
  );
});

test("scoping and per-iteration closures", async () => {
  await expectOut(
    `let x = "outer"
fn f() {
  let y = "local"
  if true {
    let y = "inner"
    print(y)
  }
  print(y)
  return x
}
print(f())
let fns = []
for i in range(3) {
  fns.push(fn() => i)
}
print(fns[0](), fns[1](), fns[2]())
`,
    "inner\nlocal\nouter\n0 1 2\n",
  );
});

test("control flow: if / while / for / break / continue", async () => {
  await expectOut(
    `let out = ""
for i in range(5) {
  if i == 2 { continue }
  if i == 4 { break }
  out += str(i)
}
print(out)
for idx, item in ["a", "b"] { print("{idx}:{item}") }
for k, v in {x: 1, y: 2} { print(k, v) }
let n = 3
let f = 1
while n > 1 {
  f *= n
  n -= 1
}
print(f)
fn grade(n) {
  if n >= 90 { return "A" }
  else if n >= 70 { return "B" }
  else { return "C" }
}
print(grade(95), grade(75), grade(10))
let label = ""
if false {
  label = "no"
}
else {
  label = "yes"
}
print(label)
`,
    "013\n0:a\n1:b\nx 1\ny 2\n6\nA B C\nyes\n",
  );
});

test("functions, closures, lambdas, function names", async () => {
  await expectOut(
    `fn fact(n) {
  if n <= 1 { return 1 }
  return n * fact(n - 1)
}
let makeCounter = fn() {
  let count = 0
  return fn() {
    count += 1
    return count
  }
}
let c = makeCounter()
print(fact(6), c(), c(), c())
let double = fn(x) => x * 2
let add = fn(a, b) { return a + b }
print(double(21), add(2, 3), double.name, add.name)
fn noReturn() {}
print(noReturn())
`,
    "720 1 2 3\n42 5 double add\nnull\n",
  );
});

test("operators: compound assignment, index and member assignment", async () => {
  await expectOut(
    `let x = 10
x -= 3
x *= 2
x /= 7
x %= 4
print(x)
let xs = [1, 2, 3]
xs[0] += 10
xs[-1] *= 5
print(xs)
let m = {count: 0}
m.count += 1
m["count"] += 2
print(m.count)
`,
    "2\n[11, 2, 15]\n3\n",
  );
});

test("try / catch and error values", async () => {
  await expectOut(
    `try {
  let x = 1 / 0
} catch e {
  print(e.name, e.message)
}
try { error("boom") } catch e { print(e.message) }
try { throw {code: 42} } catch value { print(value.code) }
try { null.missing } catch e { print("caught:", e.message) }
fn risky() { throw "deep" }
fn wrapper() {
  try { risky() } catch e { return "recovered: " + e }
  return "unreachable"
}
print(wrapper())
fn inner() { error("bad") }
try {
  inner()
} catch e {
  print("outer caught: {e.message}")
}
`,
    "RuntimeError Division by zero.\nboom\n42\ncaught: Cannot read property 'missing' of null.\nrecovered: deep\nouter caught: bad\n",
  );
});

test("uncaught runtime errors carry a stack trace", async () => {
  const source = `fn inner() {
  return 1 / 0
}
fn outer() {
  return inner()
}
outer()
`;
  const err = await expectRuntimeError(source);
  assertEqual(err.message, "Division by zero.");
  assertEqual(
    err.frames.map((f) => f.name),
    ["outer", "inner"],
    "frame names",
  );
  const formatted = formatRuntimeError(err, source, "test.tsumu");
  assert(formatted.includes("runtime error: Division by zero."), formatted);
  assert(formatted.includes("test.tsumu:2:12"), formatted);
  assert(formatted.includes("hint: Check that the right-hand side is not 0."), formatted);
  assert(formatted.includes("at inner (test.tsumu:5:10)"), formatted);
  assert(formatted.includes("at outer (test.tsumu:7:1)"), formatted);

  const thrown = await expectRuntimeError('throw "boom"');
  assertEqual(thrown.message, "Uncaught error: boom");
});

test("helpful runtime error messages", async () => {
  const breakInFn = await expectRuntimeError("fn stop() { break }\nfor i in range(1) { stop() }");
  assert(breakInFn.message.includes("'break' can only be used inside a loop."), breakInFn.message);

  const ret = await expectRuntimeError("return 1");
  assert(ret.message.includes("'return' can only be used inside a function."), ret.message);

  const arity = await expectRuntimeError(
    'fn greet(name, greeting) { return greeting + ", " + name }\ngreet("A")',
  );
  assertEqual(arity.message, "Function 'greet' expects 2 arguments, got 1. Missing: greeting.");

  const extra = await expectRuntimeError("fn f(a) { return a }\nf(1, 2)");
  assert(extra.message.includes("Received 1 extra argument."), extra.message);

  const undef = await expectRuntimeError("lenn([1, 2])");
  assertEqual(undef.message, "Undefined variable 'lenn'.");
  assertEqual(undef.hint, "Did you mean 'len'?");

  const member = await expectRuntimeError("print([1].lenght)");
  assert(member.message.includes("List has no member 'lenght'."), member.message);
  assert(member.hint?.includes("Did you mean 'length'?") ?? false, member.hint ?? "null");

  const assign = await expectRuntimeError("x = 1");
  assert(assign.message.includes("Cannot assign to undefined variable 'x'."), assign.message);
  assert(assign.hint?.includes("let x") ?? false, assign.hint ?? "null");

  const call = await expectRuntimeError("let x = 5\nx(1)");
  assert(call.message.includes("Cannot call a number value as a function."), call.message);

  const bounds = await expectRuntimeError("let xs = [1]\nxs[5]");
  assertEqual(bounds.message, "List index 5 is out of range (length 1).");
  assert(bounds.hint?.includes("Valid indices: 0..0") ?? false, bounds.hint ?? "null");

  const append = await expectRuntimeError("let xs = [1]\nxs[1] = 2");
  assert(append.message.includes("List index 1 is out of range (length 1)."), append.message);
  assert(append.hint?.includes("push") ?? false, append.hint ?? "null");

  const mixed = await expectRuntimeError('1 + "a"');
  assertEqual(mixed.message, "Operator '+' is not defined for number and string.");
  assert(mixed.hint?.includes("str(...)") ?? false, mixed.hint ?? "null");

  const immutable = await expectRuntimeError('let s = "abc"\ns[0] = "z"');
  assert(immutable.message.includes("Strings are immutable"), immutable.message);

  const deep = await expectRuntimeError("fn f(n) { return f(n + 1) }\nf(0)");
  assert(deep.message.includes("Maximum call depth exceeded (500)."), deep.message);
});

test("lists and maps: indexing, slicing, methods", async () => {
  await expectOut(
    `let xs = [1, 2, 3]
xs.push(4)
print(xs, xs.length, xs[-1])
xs[1] = 20
print(xs, xs.slice(1, 3), xs.slice(-2), xs + [5])
print(pop(xs), xs, reverse(xs))
let m = {name: "Tsumu", tags: ["ai", "lang"], "k-2": true}
print(m.name, m["k-2"], m.missing)
m.version = 0.1
m["x y"] = 10
print(m.get("missing", "none"), m.has("version"), m.length, m["x y"])
print(m.keys())
print(m.entries()[0], m.values()[3])
print(m.merge({version: 1}).version, m.version)
`,
    `[1, 2, 3, 4] 4 4
[1, 20, 3, 4] [20, 3] [3, 4] [1, 20, 3, 4, 5]
4 [1, 20, 3] [3, 20, 1]
Tsumu true null
none true 5 10
["name", "tags", "k-2", "version", "x y"]
["name", "Tsumu"] 0.1
1 0.1
`,
  );
});

test("higher-order list functions and sorting", async () => {
  await expectOut(
    `let nums = [5, 3, 1, 4]
print(nums.sort(), nums.sort(fn(a, b) => b - a), nums.reverse())
print(nums.map(fn(n) => n * 2), nums.filter(fn(n) => n > 3), nums.reduce(0, fn(acc, n) => acc + n))
print(nums.contains(4), nums.contains(9), nums.index_of(3), nums.index_of(42))
print(["a", "b", "c"].join("-"), ["x"].push("y"))
print(["pear", "apple", "fig"].sort())
print([1, 2, 3] |> map(fn(n) => n * 10) |> filter(fn(n) => n > 15) |> sum())
`,
    `[1, 3, 4, 5] [5, 4, 3, 1] [4, 1, 3, 5]
[10, 6, 2, 8] [5, 4] 13
true false 1 -1
a-b-c ["x", "y"]
["apple", "fig", "pear"]
50
`,
  );
});

test("string methods", async () => {
  await expectOut(
    `let s = "  Tsumu Lang  "
print(s.trim().upper(), s.trim().length)
print("abc".starts_with("ab"), "abc".ends_with("bc"), "abc".contains("b"))
print("a,b,,c".split(",").length, "a,b,,c".split(","))
print("hello".chars(), "hi".repeat(3))
print("a-b-c".replace("-", "+"))
print("line1\\nline2".lines())
print("abcdef".index_of("cd"), [1, 2, 3].index_of(2), [1, 2, 3].index_of(9))
print("日本語".length, "日本語"[1], "😀a".length, "😀a"[0])
print("one two  three" |> split() |> map(upper) |> join("|"))
`,
    `TSUMU LANG 10
true true true
4 ["a", "b", "", "c"]
["h", "e", "l", "l", "o"] hihihi
a+b+c
["line1", "line2"]
2 1 -1
3 本 2 😀
ONE|TWO|THREE
`,
  );
});

test("pipelines and precedence", async () => {
  await expectOut(
    `let result = range(1, 7)
  |> filter(fn(n) => n % 2 == 0)
  |> map(fn(n) => n * n)
  |> sum()
print(result)
let text = "  Hello, Tsumu  " |> trim() |> lower() |> replace(",", "!")
print(text)
print([3, 1, 2] |> sort() |> join("-"))
let parsed = "42" |> num() |> fn(n) => n + 1
print(parsed)
print(range(4) |> len() > 2)
print(null ?? [1, 2] |> sum())
print([1, 2, 3] |> map(fn(n) => n + 1) |> sum() * 2)
`,
    "56\nhello! tsumu\n1-2-3\n43\ntrue\n3\n18\n",
  );
});

test("conversions, math, range", async () => {
  await expectOut(
    `print(num("42"), num(" 3.5 "), int(4.9), int(-4.9), num(true), int("12.7"))
print(str(123) + "!", str([1, "a"]), repr("hi"), repr([true, null]))
print(bool(0), bool(""), bool(null), bool(false), bool([]))
print(len([1, 2]), len({a: 1}), len("héllo"))
print(sum(range(1, 11)))
print(min(3, 1, 2), max([4, 9, 2]), abs(-5), floor(2.9), ceil(2.1), round(2.5))
print(math.sqrt(16), math.pow(2, 10), math.floor(-1.2), math.pi > 3)
print(range(4), range(2, 8, 2), range(5, 0, -1), range(0))
print(sort([3, 1, 2]), sort(["b", "a"]))
print(list("abc"), list({a: 1}), list([1, 2]))
`,
    `42 3.5 4 -4 1 12
123! [1, "a"] "hi" [true, null]
true true false false true
2 1 5
55
1 9 5 2 3 3
4 1024 -2 true
[0, 1, 2, 3] [2, 4, 6] [5, 4, 3, 2, 1] []
[1, 2, 3] ["a", "b"]
["a", "b", "c"] [["a", 1]] [1, 2]
`,
  );
});

test("JSON roundtrip, pretty printing, and errors", async () => {
  await expectOut(
    `let obj = {name: "Tsumu", version: 0.1, tags: ["ai", "lang"], ok: true, nothing: null}
let text = json.stringify(obj)
print(text)
let back = json.parse(text)
print(back.name, back.tags[1], back.ok, back.nothing == null)
print(json.stringify({a: 1, b: [2, 3]}, 2))
`,
    `{"name":"Tsumu","version":0.1,"tags":["ai","lang"],"ok":true,"nothing":null}
Tsumu lang true true
{
  "a": 1,
  "b": [
    2,
    3
  ]
}
`,
  );
  const bad = await expectRuntimeError("json.parse('{bad')");
  assert(bad.message.includes("json.parse() failed:"), bad.message);
});

test("argv", async () => {
  const r = await run("print(argv.length, argv[0], argv[1])", { argv: ["alpha", "beta"] });
  assertEqual(r.output, "2 alpha beta\n");
});

test("tool declarations", async () => {
  await expectOut(
    `tool add(a: number, b: number) {
  "Add two numbers."
  return a + b
}
tool ping() => "pong"
print(add(2, 3), add.name, ping(), add)
`,
    "5 add pong <tool add>\n",
  );
});

test("file and env builtins", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsumu-test-"));
  const file = path.join(dir, "hello.txt");
  try {
    const code = `file.write(${JSON.stringify(file)}, "hello file")
print(file.read(${JSON.stringify(file)}))
print(file.exists(${JSON.stringify(file)}), file.exists(${JSON.stringify(file + ".nope")}))`;
    await expectOut(code, "hello file\ntrue false\n", { caps: { read: true, write: true } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  process.env.TSUMU_TEST_VAR = "abc123";
  try {
    await expectOut(
      'print(env("TSUMU_TEST_VAR"), env("TSUMU_MISSING_VAR", "fallback"))',
      "abc123 fallback\n",
      { caps: { env: true } },
    );
  } finally {
    delete process.env.TSUMU_TEST_VAR;
  }
  const missing = await expectRuntimeError('env("TSUMU_SURELY_MISSING_VAR")', {
    caps: { env: true },
  });
  assert(missing.message.includes("TSUMU_SURELY_MISSING_VAR"), missing.message);
  assert(missing.hint?.includes("fallback") ?? false, missing.hint ?? "null");
});

test("http module", async () => {
  await withServer(
    (req) => {
      if (req.url === "/hello") return { text: "world" };
      if (req.url === "/echo") return { json: { received: req.json } };
      if (req.url === "/headers") {
        const ct = req.headers["content-type"] ?? "none";
        return { text: `${req.headers["x-custom"] ?? "none"}|${ct}|${req.text}` };
      }
      return { status: 404, text: "not found" };
    },
    async (baseUrl, requests) => {
      const netOpts: RunOpts = { caps: { net: ["127.0.0.1"] } };
      let r = await run(`print(http.get(${JSON.stringify(baseUrl + "/hello")}))`, netOpts);
      assertEqual(r.output, "world\n");

      r = await run(
        `let res = http.post(${JSON.stringify(baseUrl + "/echo")}, {name: "Tsumu", n: 2})
let parsed = json.parse(res)
print(parsed.received.name, parsed.received.n)`,
        netOpts,
      );
      assertEqual(r.output, "Tsumu 2\n");
      assertEqual(requests[1].json, { name: "Tsumu", n: 2 });
      assertEqual(requests[1].headers["content-type"], "application/json");

      r = await run(
        `print(http.post(${JSON.stringify(baseUrl + "/headers")}, "raw body", {"x-custom": "yes"}))`,
        netOpts,
      );
      assert(r.output.startsWith("yes|text/plain"), r.output);
      assert(r.output.includes("|raw body\n"), r.output);

      r = await run(
        `print(http.get(${JSON.stringify(baseUrl + "/headers")}, {"x-custom": "abc"}))`,
        netOpts,
      );
      assertEqual(r.output, "abc|none|\n");

      const err = await expectRuntimeError(`http.get(${JSON.stringify(baseUrl + "/missing")})`, netOpts);
      assert(err.message.includes("HTTP 404"), err.message);
      assert(err.message.includes("not found"), err.message);
    },
  );
});

test("ai.ask and ai.chat via mock OpenAI-compatible server", async () => {
  await withServer(
    (req) => {
      const body = req.json;
      const last = body.messages[body.messages.length - 1];
      if (String(last.content).includes("MOCK_ERROR")) {
        return { status: 401, json: { error: { message: "bad key" } } };
      }
      return {
        json: {
          choices: [{ message: { role: "assistant", content: "Mock reply to: " + last.content } }],
        },
      };
    },
    async (baseUrl, requests) => {
      const netOpts: RunOpts = { caps: { net: ["127.0.0.1"] } };
      const base = JSON.stringify(baseUrl + "/v1");
      const code = `let answer = ai.ask("Hello {1 + 1}", {
  base_url: ${base},
  api_key: "test-key",
  model: "mock-model",
  system: "Be brief.",
  temperature: 0.2
})
print(answer)
let reply = ai.chat([
  {role: "user", content: "First"},
  {role: "assistant", content: "Second"},
  {role: "user", content: "Third"}
], { base_url: ${base}, api_key: "test-key", model: "mock-model" })
print(reply)
`;
      const r = await run(code, netOpts);
      assertEqual(r.output, "Mock reply to: Hello 2\nMock reply to: Third\n");

      assertEqual(requests.length, 2);
      assertEqual(requests[0].url, "/v1/chat/completions");
      assertEqual(requests[0].headers.authorization, "Bearer test-key");
      assertEqual(requests[0].json.model, "mock-model");
      assertEqual(requests[0].json.temperature, 0.2);
      assertEqual(requests[0].json.messages, [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hello 2" },
      ]);
      assertEqual(requests[1].json.messages, [
        { role: "user", content: "First" },
        { role: "assistant", content: "Second" },
        { role: "user", content: "Third" },
      ]);

      const err = await expectRuntimeError(
        `ai.ask("MOCK_ERROR", { base_url: ${base}, api_key: "k", model: "m" })`,
        netOpts,
      );
      assertEqual(err.message, "ai.ask failed (HTTP 401): bad key");
      assert(err.hint?.includes("API key") ?? false, err.hint ?? "null");
    },
  );
});

test("agent tool-calling loop via mock server", async () => {
  await withServer(
    (req, index) => {
      const body = req.json;
      if (index === 0) {
        assertEqual(body.tools.length, 2, "tool count");
        const addTool = body.tools.find((t: any) => t.function.name === "add");
        assert(addTool, "add tool schema missing");
        assertEqual(addTool.type, "function");
        assertEqual(addTool.function.description, "Add two numbers together.");
        assertEqual(addTool.function.parameters, {
          type: "object",
          properties: { a: { type: "number" }, b: { type: "number" } },
          required: ["a", "b"],
        });
        const weather = body.tools.find((t: any) => t.function.name === "get_weather");
        assert(weather, "get_weather tool schema missing");
        assertEqual(weather.function.parameters.properties.city, { type: "string" });
        assertEqual(body.messages, [
          { role: "system", content: "You are a careful assistant." },
          { role: "user", content: "What is 2 + 3?" },
        ]);
        return {
          json: {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "add", arguments: '{"a":2,"b":3}' },
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      const messages = body.messages;
      const toolMsg = messages[messages.length - 1];
      assertEqual(toolMsg.role, "tool");
      assertEqual(toolMsg.tool_call_id, "call_1");
      assertEqual(toolMsg.content, "5");
      const assistantMsg = messages[messages.length - 2];
      assertEqual(assistantMsg.role, "assistant");
      assert(Array.isArray(assistantMsg.tool_calls), "assistant tool_calls should be echoed back");
      return {
        json: { choices: [{ message: { role: "assistant", content: "The answer is 5." } }] },
      };
    },
    async (baseUrl, requests) => {
      const code = `tool add(a: number, b: number) {
  "Add two numbers together."
  return a + b
}
tool get_weather(city: string) {
  "Get the weather for a city."
  return {city: city, temp_c: 21}
}
let helper = agent({
  instructions: "You are a careful assistant.",
  tools: [add, get_weather],
  auto_tools: [add, get_weather],
  base_url: ${JSON.stringify(baseUrl + "/v1")},
  api_key: "k",
  model: "mock"
})
print(helper.run("What is 2 + 3?"))
`;
      const r = await run(code, { caps: { net: ["127.0.0.1"] } });
      assertEqual(r.output, "The answer is 5.\n");
      assertEqual(requests.length, 2);
    },
  );
});

test("agent reports tool errors back to the model", async () => {
  await withServer(
    (req, index) => {
      const body = req.json;
      if (index === 0) {
        return {
          json: {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    { id: "c1", type: "function", function: { name: "explode", arguments: "{}" } },
                    { id: "c2", type: "function", function: { name: "missing_tool", arguments: "{}" } },
                    { id: "c3", type: "function", function: { name: "add", arguments: "not json" } },
                    { id: "c4", type: "function", function: { name: "add", arguments: '{"a":"2","b":3}' } },
                    { id: "c5", type: "function", function: { name: "add", arguments: '{"a":2}' } },
                  ],
                },
              },
            ],
          },
        };
      }
      const toolMsgs = body.messages.filter((m: any) => m.role === "tool");
      assertEqual(toolMsgs.length, 5, "tool message count");
      assertEqual(toolMsgs[0].content, "Error: tool exploded");
      assert(String(toolMsgs[1].content).includes("unknown tool 'missing_tool'"), toolMsgs[1].content);
      assert(
        String(toolMsgs[2].content).includes("invalid arguments for tool 'add'"),
        toolMsgs[2].content,
      );
      // Runtime validation against type annotations: wrong type and missing argument never run the tool.
      assertEqual(
        toolMsgs[3].content,
        "Error: invalid arguments for tool 'add': argument 'a' must be number, got string.",
      );
      assertEqual(
        toolMsgs[4].content,
        "Error: invalid arguments for tool 'add': missing required argument 'b'.",
      );
      assertEqual(toolMsgs[0].tool_call_id, "c1");
      assertEqual(toolMsgs[3].tool_call_id, "c4");
      assertEqual(toolMsgs[4].tool_call_id, "c5");
      return {
        json: { choices: [{ message: { role: "assistant", content: "Recovered from tool errors." } }] },
      };
    },
    async (baseUrl) => {
      const code = `tool add(a: number, b: number) {
  "Add two numbers."
  return a + b
}
tool explode() {
  "Always fails."
  error("tool exploded")
}
let helper = agent({
  tools: [add, explode],
  auto_tools: [add, explode],
  base_url: ${JSON.stringify(baseUrl + "/v1")},
  api_key: "k",
  model: "mock",
  max_steps: 4
})
print(helper.run("Try everything."))
`;
      const r = await run(code, { caps: { net: ["127.0.0.1"] } });
      assertEqual(r.output, "Recovered from tool errors.\n");
    },
  );
});

test("agent stops after max_steps", async () => {
  await withServer(
    () => ({
      json: {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "c1", type: "function", function: { name: "add", arguments: '{"a":1,"b":2}' } },
              ],
            },
          },
        ],
      },
    }),
    async (baseUrl, requests) => {
      const code = `tool add(a: number, b: number) {
  "Add two numbers."
  return a + b
}
let helper = agent({
  tools: [add],
  auto_tools: [add],
  base_url: ${JSON.stringify(baseUrl + "/v1")},
  api_key: "k",
  model: "mock",
  max_steps: 2
})
helper.run("Loop forever")
`;
      const err = await expectRuntimeError(code, { caps: { net: ["127.0.0.1"] } });
      assert(err.message.includes("exceeded max_steps (2)"), err.message);
      assertEqual(requests.length, 2);
    },
  );
});

test("agent config validation", async () => {
  let err = await expectRuntimeError("agent({tools: [1]})");
  assert(err.message.includes("Each entry in agent 'tools' must be a function"), err.message);

  err = await expectRuntimeError("fn plain() { return 1 }\nagent({tools: [plain]})");
  assert(err.message.includes("Agent tool 'plain' must be declared with 'tool', not 'fn'."), err.message);

  err = await expectRuntimeError('agent("nope")');
  assert(err.message.includes("agent() expects a config map, got string."), err.message);

  err = await expectRuntimeError("agent({max_steps: 0})");
  assert(err.message.includes("max_steps"), err.message);

  err = await expectRuntimeError(
    'tool t() { "d"; return 1 }\ntool other() { "d"; return 2 }\nagent({tools: [t], auto_tools: [other]})',
  );
  assert(
    err.message.includes("auto_tools contains tool 'other'") &&
      err.message.includes("not in the agent's 'tools' list"),
    err.message,
  );

  err = await expectRuntimeError(
    'tool t() { "d"; return 1 }\nagent({tools: [t], auto_tools: [1]})',
  );
  assert(
    err.message.includes("auto_tools") && err.message.includes("must be tool functions"),
    err.message,
  );

  err = await expectRuntimeError(
    'tool t() { "d"; return 1 }\nagent({tools: [t], auto_tools: "t"})',
  );
  assert(
    err.message.includes("must be a list of tool functions"),
    err.message,
  );

  err = await expectRuntimeError('fn plain() { return 1 }\nagent({auto_tools: [plain]})');
  assert(err.message.includes("must be tool functions declared with 'tool'"), err.message);

  err = await expectRuntimeError("agent({mcp: [1]})");
  assert(err.message.includes("Each entry in agent 'mcp' must be a client handle"), err.message);

  err = await expectRuntimeError('agent({mcp: "x"})');
  assert(err.message.includes("agent option 'mcp' must be a list of MCP client handles"), err.message);
});

test("syntax error diagnostics", async () => {
  const cases: { src: string; msg: string; atEof?: boolean }[] = [
    { src: "let x = ", msg: "Unexpected end of input", atEof: true },
    { src: "print(1 + 2", msg: "Expected ',' or ')'", atEof: true },
    { src: "if true {\n  print(1)\n", msg: "missing closing '}'", atEof: true },
    { src: "let x = $", msg: "Unexpected character '$'" },
    { src: 'print("\\q")', msg: "Unknown escape sequence" },
    { src: "let x = 1 2", msg: "Expected a newline or ';'" },
    { src: "1 = 2", msg: "Invalid assignment target." },
    { src: "let x = [1, 2", msg: "Expected ',' or ']'", atEof: true },
    { src: "let x = {a 1}", msg: "Expected ':' after map key" },
    { src: "for x range(3) {}", msg: "Expected 'in'" },
    { src: "fn f(a: strng) {}", msg: "Unknown type 'strng'" },
    { src: 'print("unterminated)', msg: "Unterminated string literal", atEof: true },
    { src: "let x = 123abc", msg: "Invalid number literal '123abc'" },
    { src: "print(1 +)", msg: "Unexpected ')'" },
    { src: "x |> ", msg: "Unexpected end of input", atEof: true },
    { src: "let x = @", msg: "Unexpected character '@'" },
  ];
  for (const c of cases) {
    const err = await expectSyntaxError(c.src);
    assert(err.message.includes(c.msg), `source ${JSON.stringify(c.src)}: got ${JSON.stringify(err.message)}`);
    if (c.atEof !== undefined) assertEqual(err.atEof, c.atEof, `atEof for ${JSON.stringify(c.src)}`);
    const formatted = formatSyntaxError(err, c.src, "case.tsumu");
    assert(formatted.includes("syntax error:"), formatted);
    assert(formatted.includes("^"), formatted);
  }

  const src = "fn add(a, b {\n  return a + b\n}\n";
  const err = await expectSyntaxError(src);
  assert(err.message.includes("Expected ',' or ')' after parameter 'b'"), err.message);
  const formatted = formatSyntaxError(err, src, "case.tsumu");
  assert(formatted.includes("case.tsumu:1:13"), formatted);
  assert(formatted.includes("fn add(a, b {"), formatted);
});

test("examples parse; pipeline example runs", async () => {
  const agentSrc = fs.readFileSync(path.join(ROOT, "examples", "agent.tsumu"), "utf8");
  parseProgram(agentSrc);
  const mcpAgentSrc = fs.readFileSync(path.join(ROOT, "examples", "mcp_agent.tsumu"), "utf8");
  parseProgram(mcpAgentSrc);

  const pipelineSrc = fs.readFileSync(path.join(ROOT, "examples", "pipeline.tsumu"), "utf8");
  const r = await run(pipelineSrc);
  assert(r.output.includes("1. Bo: 33000"), r.output);
  assert(r.output.includes("2. Cy: 30400"), r.output);
  assert(r.output.includes("3. Aki: 19200"), r.output);
  assert(r.output.includes("grand total: 82600"), r.output);
  assert(r.output.includes("keyboard x3"), r.output);
});

test("CLI: version, help, eval, stdin, errors", async () => {
  const bin = path.join(ROOT, "bin", "tsumu.ts");
  const node = process.execPath;
  const cli = (args: string[], input?: string) =>
    spawnSync(node, [bin, ...args], { cwd: ROOT, encoding: "utf8", input });

  let r = cli(["--version"]);
  assertEqual(r.status, 0);
  assertEqual(r.stdout.trim(), "tsumu 0.4.0");

  r = cli(["--help"]);
  assertEqual(r.status, 0);
  assert(r.stdout.includes("Usage:"), r.stdout);
  assert(r.stdout.includes("TSUMU_API_KEY"), r.stdout);

  r = cli(["eval", "print(1 + 2)"]);
  assertEqual(r.status, 0, r.stderr);
  assertEqual(r.stdout, "3\n");

  r = cli(["eval", "let x = ("]);
  assertEqual(r.status, 1);
  assert(r.stderr.includes("syntax error:"), r.stderr);
  assert(r.stderr.includes("^"), r.stderr);

  r = cli(["eval", "print(1 / 0)"]);
  assertEqual(r.status, 1);
  assert(r.stderr.includes("runtime error: Division by zero."), r.stderr);
  assert(r.stderr.includes("hint:"), r.stderr);

  r = cli(["run", "does-not-exist.tsumu"]);
  assertEqual(r.status, 1);
  assert(r.stderr.includes("cannot read file"), r.stderr);

  r = cli(["eval", "let x = 1 +"]);
  assertEqual(r.status, 1);

  // piped stdin
  r = cli([], "print(6 * 7)\n");
  assertEqual(r.status, 0, r.stderr);
  assertEqual(r.stdout, "42\n");

  // script arguments
  const tmp = path.join(os.tmpdir(), `tsumu-cli-${process.pid}.tsumu`);
  fs.writeFileSync(tmp, "print(argv.length, argv[0], argv[1])\n", "utf8");
  try {
    r = cli(["run", tmp, "one", "two"]);
    assertEqual(r.status, 0, r.stderr);
    assertEqual(r.stdout, "2 one two\n");
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  // tour example
  r = cli(["run", "examples/tour.tsumu"]);
  assertEqual(r.status, 0, r.stderr);
  assert(r.stdout.includes("ツアー終了！"), r.stdout);
  assert(r.stdout.includes("sum of squares of even numbers 1..10 = 220"), r.stdout);

  // pipeline example
  r = cli(["run", "examples/pipeline.tsumu"]);
  assertEqual(r.status, 0, r.stderr);
  assert(r.stdout.includes("grand total: 82600"), r.stdout);
});

test("CLI: REPL handles expressions, persistence, and multi-line input", async () => {
  const bin = path.join(ROOT, "bin", "tsumu.ts");
  const r = spawnSync(process.execPath, [bin, "repl"], {
    cwd: ROOT,
    encoding: "utf8",
    input: "1 + 2\nlet x = 5\nx * 2\nfn add(a, b) {\n  return a + b\n}\nadd(20, 22)\n:quit\n",
  });
  assertEqual(r.status, 0, r.stderr);
  assertEqual(r.stdout, "3\n10\n42\n");
});

// ------------------------------------------------------- sandbox & approvals

test("capabilities: path, host, and env rules", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsumu-caps-"));
  try {
    const dataDir = path.join(root, "data");
    const data2Dir = path.join(root, "data2");
    const outDir = path.join(root, "out");
    fs.mkdirSync(dataDir);
    fs.mkdirSync(data2Dir);
    fs.mkdirSync(outDir);
    fs.writeFileSync(path.join(dataDir, "a.txt"), "A");
    fs.writeFileSync(path.join(data2Dir, "b.txt"), "B");

    const caps = new Capabilities({ read: [dataDir], write: [outDir] }, root);
    assertEqual(caps.checkRead(path.join(dataDir, "a.txt")), null, "read inside allowed dir");
    assertEqual(caps.checkRead("data/a.txt"), null, "relative read inside allowed dir");
    assert(caps.checkRead(dataDir) === null, "allowed dir itself");
    assert(caps.checkRead(path.join(data2Dir, "b.txt")) !== null, "sibling prefix dir must be denied");
    assert(caps.checkRead(path.join(dataDir, "..", "data2", "b.txt")) !== null, "traversal must be denied");
    assert(caps.checkRead(path.join(root, "outsider.txt")) !== null, "outside must be denied");
    assertEqual(caps.checkWrite(path.join(outDir, "new.txt")), null, "write new file in allowed dir");
    assert(caps.checkWrite(path.join(dataDir, "a.txt")) !== null, "write inside read-only dir must be denied");

    const none = new Capabilities({}, root);
    const denyRead = none.checkRead("x");
    assert(denyRead !== null && denyRead.hint.includes("--allow-read"), "default deny read with hint");
    const denyWrite = none.checkWrite("x");
    assert(denyWrite !== null && denyWrite.message.includes("writing"), "default deny write");

    const envCaps = new Capabilities({ env: ["HOME"] }, root);
    assertEqual(envCaps.checkEnv("HOME"), null);
    assert(envCaps.checkEnv("PATH") !== null, "unlisted env var must be denied");

    const net = new Capabilities(
      { net: ["api.example.com", "*.example.org", "localhost:11434", "https://secure.test/v1", "[::1]:8080"] },
      root,
    );
    assertEqual(net.checkNet("https://api.example.com/v1/chat"), null);
    assertEqual(net.checkNet("https://API.EXAMPLE.COM:443/v1"), null);
    assert(net.checkNet("https://evil.com/") !== null, "unlisted host must be denied");
    assert(net.checkNet("https://api.example.com.evil.com/") !== null, "suffix trick must be denied");
    assertEqual(net.checkNet("https://a.example.org/x"), null);
    assertEqual(net.checkNet("https://deep.a.example.org/x"), null);
    assert(net.checkNet("https://example.org/x") !== null, "wildcard must not match bare domain");
    assert(net.checkNet("https://notexample.org/x") !== null, "similar domain must be denied");
    assertEqual(net.checkNet("http://localhost:11434/v1"), null);
    assert(net.checkNet("http://localhost:9999/v1") !== null, "port-restricted rule must deny other ports");
    assertEqual(net.checkNet("https://secure.test/anything"), null);
    assertEqual(net.checkNet("http://[::1]:8080/v1"), null);
    assert(net.checkNet("http://[::1]:9090/v1") !== null, "IPv6 port restriction must hold");
    const denied = net.checkNet("https://evil.com/");
    assert(denied !== null && denied.message.includes("'evil.com:443'"), denied?.message ?? "null");
    assert(denied !== null && denied.hint.includes("--allow-net=evil.com:443"), denied?.hint ?? "null");

    const allowAll = new Capabilities({ read: true, write: true, net: true, env: true }, root);
    assertEqual(allowAll.checkRead(path.join(root, "anything")), null);
    assertEqual(allowAll.checkNet("https://anything.invalid/"), null);
    assertEqual(allowAll.checkEnv("ANYTHING"), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox: default deny for file, env, http, and AI; scoped grants", async () => {
  let err = await expectRuntimeError('file.read("secret.txt")');
  assert(err.message.includes("Permission denied") && err.message.includes("reading 'secret.txt'"), err.message);
  assert(err.hint?.includes("--allow-read") ?? false, err.hint ?? "null");

  err = await expectRuntimeError('file.write("x.txt", "data")');
  assert(err.message.includes("Permission denied") && err.message.includes("writing 'x.txt'"), err.message);
  assert(err.hint?.includes("--allow-write") ?? false, err.hint ?? "null");

  err = await expectRuntimeError('file.exists("x.txt")');
  assert(err.message.includes("Permission denied"), err.message);

  process.env.TSUMU_SANDBOX_SECRET = "top-secret";
  try {
    err = await expectRuntimeError('env("TSUMU_SANDBOX_SECRET")');
    assert(
      err.message.includes("Permission denied") && err.message.includes("TSUMU_SANDBOX_SECRET"),
      err.message,
    );
    assert(err.hint?.includes("--allow-env=TSUMU_SANDBOX_SECRET") ?? false, err.hint ?? "null");

    await expectOut('print(env("TSUMU_SANDBOX_SECRET"))', "top-secret\n", {
      caps: { env: ["TSUMU_SANDBOX_SECRET"] },
    });
    err = await expectRuntimeError('env("TSUMU_SANDBOX_SECRET_2", "d")', {
      caps: { env: ["TSUMU_SANDBOX_SECRET"] },
    });
    assert(err.message.includes("Permission denied"), err.message);
  } finally {
    delete process.env.TSUMU_SANDBOX_SECRET;
  }

  err = await expectRuntimeError('http.get("http://127.0.0.1:9/never")');
  assert(err.message.includes("Permission denied") && err.message.includes("127.0.0.1:9"), err.message);
  assert(err.hint?.includes("--allow-net=127.0.0.1:9") ?? false, err.hint ?? "null");

  err = await expectRuntimeError(
    'ai.ask("hi", {base_url: "https://example.com/v1", api_key: "k", model: "m"})',
  );
  assert(err.message.includes("Permission denied") && err.message.includes("example.com:443"), err.message);
  assert(err.hint?.includes("--allow-net=example.com:443") ?? false, err.hint ?? "null");

  // Scoped grants: read only inside dataDir, write only inside outDir.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsumu-sandbox-"));
  try {
    const dataDir = path.join(root, "data");
    const outDir = path.join(root, "out");
    fs.mkdirSync(dataDir);
    fs.mkdirSync(outDir);
    const input = path.join(dataDir, "in.txt");
    fs.writeFileSync(input, "input-data", "utf8");
    fs.writeFileSync(path.join(root, "secret.txt"), "root-secret", "utf8");
    const caps: Partial<CapabilityPolicy> = { read: [dataDir, outDir], write: [outDir] };

    await expectOut(`print(file.read(${JSON.stringify(input)}))`, "input-data\n", { caps, cwd: root });
    const w = await expectRuntimeError(
      `file.write(${JSON.stringify(path.join(dataDir, "evil.txt"))}, "x")`,
      { caps, cwd: root },
    );
    assert(w.message.includes("Permission denied"), w.message);
    assert(w.hint?.includes("--allow-write") ?? false, w.hint ?? "null");

    const traversal = await expectRuntimeError(
      `file.read(${JSON.stringify(path.join(dataDir, "..", "secret.txt"))})`,
      { caps, cwd: root },
    );
    assert(traversal.message.includes("Permission denied"), traversal.message);

    const okOut = path.join(outDir, "out.txt");
    await expectOut(
      `file.write(${JSON.stringify(okOut)}, "done")
print(file.read(${JSON.stringify(okOut)}))`,
      "done\n",
      { caps, cwd: root },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sandbox: network allowlist and redirect checks", async () => {
  await withServer(
    (req) => {
      if (req.url === "/hello") return { text: "world" };
      if (req.url === "/redirect-same") return { status: 302, headers: { location: "/hello" }, text: "" };
      if (req.url === "/redirect-cross") {
        const hostHeader = req.headers.host;
        const hostValue = Array.isArray(hostHeader) ? (hostHeader[0] ?? "") : (hostHeader ?? "");
        const port = hostValue.split(":")[1] ?? "80";
        return { status: 302, headers: { location: `http://localhost:${port}/hello` }, text: "" };
      }
      if (req.url === "/redirect-cross-auth") {
        const hostHeader = req.headers.host;
        const hostValue = Array.isArray(hostHeader) ? (hostHeader[0] ?? "") : (hostHeader ?? "");
        const port = hostValue.split(":")[1] ?? "80";
        return { status: 302, headers: { location: `http://localhost:${port}/auth` }, text: "" };
      }
      if (req.url === "/redirect-same-auth") {
        return { status: 302, headers: { location: "/auth" }, text: "" };
      }
      if (req.url === "/auth") {
        const authHeader = req.headers.authorization;
        const authValue = Array.isArray(authHeader) ? authHeader[0] : authHeader;
        return { text: authValue ?? "none" };
      }
      return { status: 404, text: "nope" };
    },
    async (baseUrl) => {
      const port = new URL(baseUrl).port;
      const hello = JSON.stringify(baseUrl + "/hello");
      const redirSame = JSON.stringify(baseUrl + "/redirect-same");
      const redirCross = JSON.stringify(baseUrl + "/redirect-cross");
      const redirSameAuth = JSON.stringify(baseUrl + "/redirect-same-auth");
      const redirCrossAuth = JSON.stringify(baseUrl + "/redirect-cross-auth");

      // Exact host allowlist works.
      let r = await run(`print(http.get(${hello}))`, { caps: { net: ["127.0.0.1"] } });
      assertEqual(r.output, "world\n");

      // Host not in allowlist is denied before any request is made.
      let err = await expectRuntimeError(`http.get(${hello})`, { caps: { net: ["localhost"] } });
      assert(err.message.includes("Permission denied"), err.message);
      assert(err.message.includes(`127.0.0.1:${port}`), err.message);
      assert(err.hint?.includes(`--allow-net=127.0.0.1:${port}`) ?? false, err.hint ?? "null");

      // Same-host redirect is followed.
      r = await run(`print(http.get(${redirSame}))`, { caps: { net: ["127.0.0.1"] } });
      assertEqual(r.output, "world\n");

      // Cross-host redirect to a disallowed host must be denied (no SSRF via redirect).
      err = await expectRuntimeError(`http.get(${redirCross})`, { caps: { net: ["127.0.0.1"] } });
      assert(err.message.includes("Permission denied"), err.message);
      assert(err.message.includes(`localhost:${port}`), err.message);
      assert(err.hint?.includes(`--allow-net=localhost:${port}`) ?? false, err.hint ?? "null");

      // ...and works once both hosts are granted.
      r = await run(`print(http.get(${redirCross}))`, { caps: { net: ["127.0.0.1", "localhost"] } });
      assertEqual(r.output, "world\n");

      // Credentials sent as headers stay on the same origin across redirects...
      r = await run(`print(http.get(${redirSameAuth}, {authorization: "Bearer topsecret"}))`, {
        caps: { net: ["127.0.0.1"] },
      });
      assertEqual(r.output, "Bearer topsecret\n");

      // ...but are stripped when a redirect crosses origins (even between allowed hosts).
      r = await run(`print(http.get(${redirCrossAuth}, {authorization: "Bearer topsecret"}))`, {
        caps: { net: ["127.0.0.1", "localhost"] },
      });
      assertEqual(r.output, "none\n");
    },
  );
});

test("tool approvals: default deny, auto_tools, host approver, operator overrides", async () => {
  await withServer(
    (req) => {
      const messages = req.json.messages;
      const last = messages[messages.length - 1];
      if (last.role === "tool") {
        return {
          json: { choices: [{ message: { role: "assistant", content: "TOOL:" + last.content } }] },
        };
      }
      return {
        json: {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "c1",
                    type: "function",
                    function: { name: "add", arguments: '{"a":2,"b":3}' },
                  },
                ],
              },
            },
          ],
        },
      };
    },
    async (baseUrl) => {
      const netCaps: Partial<CapabilityPolicy> = { net: ["127.0.0.1"] };
      const makeCode = (extraConfig: string): string => `tool add(a: number, b: number) {
  "Add two numbers."
  return a + b
}
let helper = agent({
  tools: [add],
  ${extraConfig}
  base_url: ${JSON.stringify(baseUrl + "/v1")},
  api_key: "k",
  model: "mock"
})
print(helper.run("go"))
`;

      // 1. Default: a tool that is not auto-approved and has no approver is denied.
      let events: ToolEvent[] = [];
      let r = await run(makeCode(""), {
        caps: netCaps,
        toolPolicy: { onToolEvent: (ev) => events.push(ev) },
      });
      assert(r.output.includes("Error: permission denied for tool 'add'"), r.output);
      assert(r.output.includes("requires approval"), r.output);
      assertEqual(events.length, 1);
      assertEqual(events[0].allowed, false);
      assert(events[0].reason.includes("requires approval"), events[0].reason);

      // 2. auto_tools in the agent config allows it without a prompt.
      events = [];
      r = await run(makeCode("auto_tools: [add],"), {
        caps: netCaps,
        toolPolicy: { onToolEvent: (ev) => events.push(ev) },
      });
      assertEqual(r.output, "TOOL:5\n");
      assertEqual(events[0].allowed, true);
      assertEqual(events[0].reason, "auto_tools in agent config");

      // 3. Host approver is consulted with the tool name, description, and evaluated args.
      const asked: any[] = [];
      r = await run(makeCode(""), {
        caps: netCaps,
        toolPolicy: {
          approver: async (req) => {
            asked.push(req);
            return true;
          },
        },
      });
      assertEqual(r.output, "TOOL:5\n");
      assertEqual(asked.length, 1);
      assertEqual(asked[0].name, "add");
      assertEqual(asked[0].description, "Add two numbers.");
      assertEqual(asked[0].args, [2, 3]);

      // 4. Host approver rejecting the call keeps the tool from running.
      r = await run(makeCode(""), {
        caps: netCaps,
        toolPolicy: { approver: () => false },
      });
      assert(r.output.includes("permission denied for tool 'add'"), r.output);
      assert(r.output.includes("rejected by approver"), r.output);

      // 5. Operator deny overrides auto_tools and even an approving approver.
      let approverCalled = false;
      r = await run(makeCode("auto_tools: [add],"), {
        caps: netCaps,
        toolPolicy: {
          deny: ["add"],
          approver: () => {
            approverCalled = true;
            return true;
          },
        },
      });
      assert(r.output.includes("denied by operator policy"), r.output);
      assertEqual(approverCalled, false);

      // 6. Operator forceAsk overrides auto_tools.
      let askCount = 0;
      r = await run(makeCode("auto_tools: [add],"), {
        caps: netCaps,
        toolPolicy: {
          forceAsk: ["add"],
          approver: () => {
            askCount++;
            return true;
          },
        },
      });
      assertEqual(r.output, "TOOL:5\n");
      assertEqual(askCount, 1);

      r = await run(makeCode("auto_tools: [add],"), {
        caps: netCaps,
        toolPolicy: { forceAsk: ["add"] },
      });
      assert(r.output.includes("permission denied for tool 'add'"), r.output);
      assert(r.output.includes("operator policy requires approval"), r.output);

      // 7. Operator approve list / approve-all allow tools without auto_tools.
      r = await run(makeCode(""), { caps: netCaps, toolPolicy: { approve: ["add"] } });
      assertEqual(r.output, "TOOL:5\n");
      r = await run(makeCode(""), { caps: netCaps, toolPolicy: { approve: true } });
      assertEqual(r.output, "TOOL:5\n");

      // 8. Without network capability, the agent cannot even reach the model.
      const err = await expectRuntimeError(makeCode("auto_tools: [add],"));
      assert(err.message.includes("Permission denied") && err.message.includes("network"), err.message);
    },
  );
});

test("CLI: sandbox flags for read, env, allow-all, and run", async () => {
  const bin = path.join(ROOT, "bin", "tsumu.ts");
  const cli = (args: string[], input?: string) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: ROOT, encoding: "utf8", input });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsumu-cli-cap-"));
  const secret = path.join(dir, "secret.txt");
  const script = path.join(dir, "read.tsumu");
  fs.writeFileSync(secret, "s3cr3t", "utf8");
  fs.writeFileSync(script, `print(file.read(${JSON.stringify(secret)}))\n`, "utf8");
  try {
    // Default deny.
    let r = cli(["eval", `print(file.read(${JSON.stringify(secret)}))`]);
    assertEqual(r.status, 1);
    assert(r.stderr.includes("Permission denied"), r.stderr);
    assert(r.stderr.includes("--allow-read"), r.stderr);

    // Scoped grant before the subcommand.
    r = cli([`--allow-read=${dir}`, "eval", `print(file.read(${JSON.stringify(secret)}))`]);
    assertEqual(r.status, 0, r.stderr);
    assertEqual(r.stdout, "s3cr3t\n");

    // --allow-all grants everything.
    r = cli(["--allow-all", "eval", `print(file.exists(${JSON.stringify(secret)}))`]);
    assertEqual(r.status, 0, r.stderr);
    assertEqual(r.stdout, "true\n");

    // Flags after 'run'.
    r = cli(["run", `--allow-read=${dir}`, script]);
    assertEqual(r.status, 0, r.stderr);
    assertEqual(r.stdout, "s3cr3t\n");

    r = cli(["run", script]);
    assertEqual(r.status, 1);
    assert(r.stderr.includes("Permission denied"), r.stderr);

    // Env allowlist.
    process.env.TSUMU_CLI_TEST = "hello-env";
    try {
      r = cli(["eval", 'print(env("TSUMU_CLI_TEST"))']);
      assertEqual(r.status, 1);
      assert(r.stderr.includes("Permission denied"), r.stderr);
      r = cli(["--allow-env=TSUMU_CLI_TEST", "eval", 'print(env("TSUMU_CLI_TEST"))']);
      assertEqual(r.status, 0, r.stderr);
      assertEqual(r.stdout, "hello-env\n");
    } finally {
      delete process.env.TSUMU_CLI_TEST;
    }

    // Unknown option.
    r = cli(["--bogus", "eval", "print(1)"]);
    assertEqual(r.status, 2);
    assert(r.stderr.includes("Unknown option '--bogus'"), r.stderr);

    // Help lists the security flags.
    r = cli(["--help"]);
    assert(r.stdout.includes("--allow-read"), r.stdout);
    assert(r.stdout.includes("--approve-tools"), r.stdout);
    assert(r.stdout.includes("--trace-tools"), r.stdout);
    assert(r.stdout.includes("DENY everything"), r.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: REPL :approve and :revoke tool commands", async () => {
  const bin = path.join(ROOT, "bin", "tsumu.ts");
  const r = spawnSync(process.execPath, [bin, "repl"], {
    cwd: ROOT,
    encoding: "utf8",
    input: ":help\n:approve my_tool\n:approve all\n:revoke all\n:revoke my_tool\n:quit\n",
  });
  assertEqual(r.status, 0, r.stderr);
  assert(r.stdout.includes(":approve"), r.stdout);
  assert(r.stdout.includes("(tool 'my_tool' approved for this session)"), r.stdout);
  assert(r.stdout.includes("(all tools approved for this session)"), r.stdout);
  assert(r.stdout.includes("(tool approvals cleared)"), r.stdout);
  assert(r.stdout.includes("(tool 'my_tool' is no longer approved)"), r.stdout);
});

test("CLI option parser: flags, merging, and passthrough", async () => {
  const opts = defaultCliOptions();
  const rest = parseLeadingFlags(
    [
      "--allow-read=a,b",
      "--allow-read=c",
      "--allow-net",
      "--allow-env=X,Y",
      "--approve-tools=add",
      "--ask-tools",
      "--deny-tools=rm",
      "--trace-tools",
      "run",
      "x.tsumu",
    ],
    opts,
  );
  assertEqual(rest, ["run", "x.tsumu"]);
  assertEqual(opts.allowRead, ["a", "b", "c"]);
  assertEqual(opts.allowNet, true);
  assertEqual(opts.allowEnv, ["X", "Y"]);
  assertEqual(opts.allowWrite, false);
  assertEqual(opts.approveTools, ["add"]);
  assertEqual(opts.forceAskTools, true);
  assertEqual(opts.denyTools, ["rm"]);
  assertEqual(opts.traceTools, true);
  assertEqual(capabilityPolicyFromOptions(opts), {
    read: ["a", "b", "c"],
    write: false,
    net: true,
    env: ["X", "Y"],
  });

  const all = defaultCliOptions();
  assertEqual(parseLeadingFlags(["--allow-all", "--approve-tools"], all), []);
  assertEqual(capabilityPolicyFromOptions(all), { read: true, write: true, net: true, env: true });
  assertEqual(all.approveTools, true);

  // Stops at the first non-flag: everything after is left for the script.
  const argsOpts = defaultCliOptions();
  assertEqual(parseLeadingFlags(["script.tsumu", "--allow-all"], argsOpts), [
    "script.tsumu",
    "--allow-all",
  ]);
  assertEqual(argsOpts.allowRead, false);

  // Help/version are left for the main dispatcher.
  assertEqual(parseLeadingFlags(["--allow-read", "--help"], defaultCliOptions()), ["--help"]);

  for (const bad of [["--nope"], ["--allow-read="], ["--allow-all=1"]]) {
    let threw = false;
    try {
      parseLeadingFlags(bad, defaultCliOptions());
    } catch (e) {
      threw = e instanceof FlagError;
    }
    assert(threw, `expected FlagError for ${JSON.stringify(bad)}`);
  }

  const traced = baseToolPolicy(opts);
  assert(typeof traced.onToolEvent === "function", "--trace-tools wires onToolEvent");
  assertEqual(traced.approve, ["add"]);
});

// ------------------------------------------------------------------ MCP client tests

const MOCK_MCP = path.join(ROOT, "tests", "mock-mcp-server.mjs");

function mockMcpServers(extra: Record<string, unknown> = {}): Record<string, McpServerConfig> {
  return parseMcpServers({
    mock: {
      command: process.execPath,
      args: [MOCK_MCP],
      env: { CUSTOM_VAR: "hello-from-config" },
      timeout_ms: 3000,
      ...extra,
    },
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidDeath(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

test("JSON Schema validator shared by tool annotations and MCP inputSchema", async () => {
  const objSchema = {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
  };
  assertEqual(validateToolArgumentsSchema(objSchema, { a: 2, b: 3 }), null);
  assertEqual(validateToolArgumentsSchema(objSchema, { a: "2", b: 3 }), "argument 'a' must be number, got string");
  assertEqual(validateToolArgumentsSchema(objSchema, { a: 2 }), "missing required argument 'b'");
  assertEqual(
    validateToolArgumentsSchema({ ...objSchema, additionalProperties: false }, { a: 2, b: 3, c: 4 }),
    "argument 'c' is not an allowed argument",
  );

  const nested = {
    type: "object",
    properties: {
      filter: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1 } },
        required: ["limit"],
      },
      tags: { type: "array", items: { type: "string" } },
      mode: { enum: ["fast", "slow"] },
      value: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
    required: ["filter"],
  };
  assertEqual(validateToolArgumentsSchema(nested, { filter: { limit: 2 }, tags: ["a"], value: null }), null);
  assertEqual(validateToolArgumentsSchema(nested, { filter: { limit: 1.5 } }), "argument 'filter.limit' must be integer, got number");
  assertEqual(validateToolArgumentsSchema(nested, { filter: { limit: 0 } }), "argument 'filter.limit' must be >= 1");
  assertEqual(validateToolArgumentsSchema(nested, { filter: {} }), "missing required argument 'filter.limit'");
  assertEqual(validateToolArgumentsSchema(nested, { filter: { limit: 1 }, tags: ["a", 2] }), "argument 'tags[1]' must be string, got integer");
  assertEqual(validateToolArgumentsSchema(nested, { filter: { limit: 1 }, mode: "medium" }), 'argument \'mode\' must be one of "fast", "slow"');
  assertEqual(validateToolArgumentsSchema(nested, { filter: { limit: 1 }, value: 3 }), "argument 'value' must be string or null, got integer");

  const withRef = {
    type: "object",
    $defs: { point: { type: "object", properties: { x: { type: "number" } }, required: ["x"] } },
    properties: { p: { $ref: "#/$defs/point" } },
    required: ["p"],
  };
  assertEqual(validateToolArgumentsSchema(withRef, { p: { x: 1 } }), null);
  assertEqual(validateToolArgumentsSchema(withRef, { p: { x: "no" } }), "argument 'p.x' must be number, got string");
  assertEqual(validateToolArgumentsSchema(withRef, { p: {} }), "missing required argument 'p.x'");

  assertEqual(mcpExposedName("math", "add"), "mcp__math__add");
  assertEqual(mcpExposedName("my.server", "do thing"), "mcp__my_server__do_thing");
  assert(mcpExposedName("s", "x".repeat(80)).length <= 60, "exposed name capped at 60 chars");
});

test("MCP: config parsing, lazy spawn, and opt-in registry", async () => {
  const parsed = parseMcpServers({
    m: { command: "node", args: ["x.js"], env: { A: "1" }, timeout_ms: 500, startup_timeout_ms: 1000, inherit_env: false },
  });
  assertEqual(parsed.m.args, ["x.js"]);
  assertEqual(parsed.m.env, { A: "1" });
  assertEqual(parsed.m.timeoutMs, 500);
  assertEqual(parsed.m.startupTimeoutMs, 1000);
  assertEqual(parsed.m.inheritEnv, false);

  const rejects = (raw: unknown, needle: string) => {
    let msg = "";
    try {
      parseMcpServers(raw);
    } catch (e) {
      msg = e instanceof Error ? e.message : String(e);
    }
    assert(msg.includes(needle), `expected error containing ${JSON.stringify(needle)}, got ${JSON.stringify(msg)}`);
  };
  rejects({ "bad name": { command: "x" } }, "invalid MCP server name");
  rejects({ m: { command: "x", bogus: 1 } }, "unknown option 'bogus'");
  rejects({ m: { command: "" } }, "'command'");
  rejects({ m: { command: "x", timeout_ms: -1 } }, "'timeout_ms'");
  rejects({ m: { command: "x", args: "nope" } }, "'args'");
  rejects({ m: { command: "x", env: { A: 1 } } }, "'env.A'");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsumu-mcp-cfg-"));
  try {
    const cfgFile = path.join(dir, "mcp.json");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ servers: { broken: { command: "tsumu-definitely-not-a-real-command-xyz" } } }),
      "utf8",
    );
    const servers = loadMcpServerFile(cfgFile);
    assertEqual(Object.keys(servers), ["broken"]);

    let out = "";
    const interp = new Interpreter({ output: (t) => { out += t; }, mcpServers: servers });
    try {
      await interp.run("print(mcp.servers())", "<session>");
      assertEqual(out, '["broken"]\n');
      assertEqual(interp.mcp.connections.size, 0, "listing servers must not spawn them");

      let err: unknown = null;
      try {
        await interp.run("mcp.connect('broken')", "<session>");
      } catch (e) {
        err = e;
      }
      assert(err instanceof LumiRuntimeError, "expected runtime error");
      assert(
        err.message.includes("broken") && (err.message.includes("failed to start") || err.message.includes("ENOENT")),
        err.message,
      );

      err = null;
      try {
        await interp.run("mcp.connect('nope')", "<session>");
      } catch (e) {
        err = e;
      }
      assert(err instanceof LumiRuntimeError, "expected a runtime error");
      assertEqual(err.message, "MCP server 'nope' is not enabled.");
      assert(err.hint?.includes("--mcp=<file>") ?? false, err.hint ?? "null");
    } finally {
      interp.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP: tools/list pagination, tools/call, approval, validation, env isolation, cleanup", async () => {
  process.env.TSUMU_MCP_SECRET = "parent-secret";
  const servers = mockMcpServers();
  let out = "";
  const asked: { name: string; description: string | null; args: LumiValue[] }[] = [];
  const events: ToolEvent[] = [];
  let pid = 0;
  const interp = new Interpreter({
    output: (t) => {
      out += t;
    },
    mcpServers: servers,
    toolPolicy: {
      approver: async (req) => {
        asked.push(req);
        return true;
      },
      onToolEvent: (ev) => events.push(ev),
    },
  });
  try {
    await interp.run(
      `let mock = mcp.connect('mock')
print(mock.server, mock.tools.length)
print(mock.call('add', {a: 2, b: 3}))
print(mock.call('echo', {message: 'hi'}))
print(mock.call('nested', {filter: {limit: 2}}))
print(mock.call('get_env', {name: 'CUSTOM_VAR'}))
print(mock.call('get_env', {name: 'TSUMU_MCP_SECRET'}))
print(mock.call('get_env', {name: 'PATH'}) != 'MISSING')
print(mock.call('noise'))
print(mock.call('ping_client'))
`,
      "<session>",
    );
    assertEqual(
      out,
      [
        "mock 12",
        "5",
        "echo:hi",
        'nested:{"limit":2}',
        "hello-from-config",
        "MISSING",
        "true",
        "noise-ok",
        "client_error:-32601",
        "",
      ].join("\n"),
    );
    assertEqual(asked.length, 8, "approver calls");
    assertEqual(asked[0].name, "mcp:mock/add");
    assertEqual(asked[0].description, "Add two numbers.");
    const firstArgs = asked[0].args[0];
    assert(
      firstArgs instanceof Map && (firstArgs as any).get("a") === 2 && (firstArgs as any).get("b") === 3,
      "approver sees the args map",
    );
    assertEqual(
      events.map((e) => e.name),
      [
        "mcp:mock/add",
        "mcp:mock/echo",
        "mcp:mock/nested",
        "mcp:mock/get_env",
        "mcp:mock/get_env",
        "mcp:mock/get_env",
        "mcp:mock/noise",
        "mcp:mock/ping_client",
      ],
    );
    assert(events.every((e) => e.allowed), "all calls approved");

    // inputSchema validation happens before approval and execution.
    const before = asked.length;
    let err: unknown = null;
    try {
      await interp.run("mock.call('add', {a: '2', b: 3})", "<session>");
    } catch (e) {
      err = e;
    }
    assert(err instanceof LumiRuntimeError, "expected validation error");
    assertEqual(err.message, "Invalid arguments for MCP tool 'mcp:mock/add': argument 'a' must be number, got string.");
    assertEqual(asked.length, before, "invalid args must not reach the approver");

    err = null;
    try {
      await interp.run("mock.call('add', {a: 1})", "<session>");
    } catch (e) {
      err = e;
    }
    assert(err instanceof LumiRuntimeError, "expected a runtime error");
    assertEqual(err.message, "Invalid arguments for MCP tool 'mcp:mock/add': missing required argument 'b'.");

    // MCP isError results become runtime errors for direct calls.
    err = null;
    try {
      await interp.run("mock.call('fail')", "<session>");
    } catch (e) {
      err = e;
    }
    assert(err instanceof LumiRuntimeError, "expected a runtime error");
    assertEqual(err.message, "MCP tool 'mcp:mock/fail' returned an error: tool failed deliberately");

    // Large result text is capped.
    const bigVal = await interp.run("mock.call('big')", "<session>");
    assert(typeof bigVal === "string", "big result is a string");
    assertEqual(bigVal.length, MCP_MAX_RESULT_CHARS + MCP_RESULT_TRUNCATED_SUFFIX.length);
    assert(bigVal.endsWith(MCP_RESULT_TRUNCATED_SUFFIX), "truncated suffix");

    // Capture the server pid before removing the approver.
    const pidVal = await interp.run("mock.call('pid')", "<session>");
    pid = Number(pidVal);
    assert(Number.isInteger(pid) && pid > 0, `pid result: ${String(pidVal)}`);
    assert(isPidAlive(pid), "server process should be alive before dispose()");

    // Without an approver (and no operator approval), the call is denied.
    interp.toolPolicy.approver = undefined;
    err = null;
    try {
      await interp.run("mock.call('add', {a: 1, b: 2})", "<session>");
    } catch (e) {
      err = e;
    }
    assert(err instanceof LumiRuntimeError, "expected a runtime error");
    assert(err.message.includes("Permission denied for MCP tool 'mcp:mock/add'"), err.message);
    assert(err.message.includes("requires approval"), err.message);
    assert(err.hint?.includes("--approve-tools=mcp:mock/add") ?? false, err.hint ?? "null");
  } finally {
    interp.dispose();
    delete process.env.TSUMU_MCP_SECRET;
  }
  assert(await waitForPidDeath(pid), "MCP server process should be killed after dispose()");
});

test("MCP: timeouts, crashes, and oversized stdout stop the server safely", async () => {
  // 1. Request timeout kills the server and rejects the pending call.
  {
    const interp = new Interpreter({
      mcpServers: mockMcpServers({ timeout_ms: 150 }),
      toolPolicy: { approve: true },
      output: () => {},
    });
    try {
      await interp.run("let m = mcp.connect('mock')", "<session>");
      let err: unknown = null;
      const started = Date.now();
      try {
        await interp.run("m.call('slow')", "<session>");
      } catch (e) {
        err = e;
      }
      const elapsed = Date.now() - started;
      assert(err instanceof LumiRuntimeError, "expected timeout error");
      assert(err.message.includes("timed out after 150 ms"), err.message);
      assert(elapsed < 1400, `timeout should fire quickly (took ${elapsed} ms)`);

      err = null;
      try {
        await interp.run("m.call('echo', {message: 'x'})", "<session>");
      } catch (e) {
        err = e;
      }
      assert(err instanceof LumiRuntimeError, "expected a runtime error");
      assert(err.message.includes("is not running"), err.message);
      assert(err.hint?.includes("mcp.connect('mock')") ?? false, err.hint ?? "null");
    } finally {
      interp.dispose();
    }
  }

  // 2. A crashed server surfaces exit code and the stderr tail.
  {
    const interp = new Interpreter({
      mcpServers: mockMcpServers(),
      toolPolicy: { approve: true },
      output: () => {},
    });
    try {
      await interp.run("let m = mcp.connect('mock')", "<session>");
      let err: unknown = null;
      try {
        await interp.run("m.call('crash')", "<session>");
      } catch (e) {
        err = e;
      }
      assert(err instanceof LumiRuntimeError, "expected crash error");
      assert(err.message.includes("exited unexpectedly (code 3)"), err.message);
      assert(err.message.includes("boom from stderr"), err.message);
    } finally {
      interp.dispose();
    }
  }

  // 3. Oversized stdout without a newline hits the buffer limit and stops the server.
  {
    const interp = new Interpreter({
      mcpServers: mockMcpServers(),
      toolPolicy: { approve: true },
      output: () => {},
    });
    try {
      await interp.run("let m = mcp.connect('mock')", "<session>");
      let err: unknown = null;
      try {
        await interp.run("m.call('huge')", "<session>");
      } catch (e) {
        err = e;
      }
      assert(err instanceof LumiRuntimeError, "expected stdout buffer error");
      assert(err.message.includes("stdout buffer limit"), err.message);
      assert(err.message.includes("stopped"), err.message);
    } finally {
      interp.dispose();
    }
  }
});

test("MCP agent integration: schema exposure, default deny, operator approval, validation", async () => {
  await withServer(
    (req) => {
      const body = req.json;
      const messages = body.messages;
      const firstUser = messages.find((m: any) => m.role === "user");
      const scenario = String(firstUser?.content ?? "");
      const last = messages[messages.length - 1];
      if (last.role === "tool") {
        return { json: { choices: [{ message: { role: "assistant", content: "FINAL:" + last.content } }] } };
      }
      const mcpAdd = body.tools.find((t: any) => t.function && t.function.name === "mcp__mock__add");
      assert(mcpAdd, "MCP tool mcp__mock__add missing from the model's tools");
      assertEqual(mcpAdd.function.description, "Add two numbers.");
      assertEqual(mcpAdd.function.parameters, {
        type: "object",
        properties: { a: { type: "number" }, b: { type: "number" } },
        required: ["a", "b"],
      });
      let fnName = "mcp__mock__add";
      let args = '{"a":2,"b":3}';
      if (scenario === "BADARGS") args = '{"a":"2","b":3}';
      if (scenario === "FAILTOOL") fnName = "mcp__mock__fail";
      return {
        json: {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "c1", type: "function", function: { name: fnName, arguments: args } },
                ],
              },
            },
          ],
        },
      };
    },
    async (baseUrl) => {
      const servers = mockMcpServers();
      const base = JSON.stringify(baseUrl + "/v1");
      const netCaps: Partial<CapabilityPolicy> = { net: ["127.0.0.1"] };
      const makeCode = (scenario: string): string => `let mock = mcp.connect('mock')
let helper = agent({
  instructions: "Use MCP tools.",
  mcp: [mock],
  base_url: ${base},
  api_key: "k",
  model: "mock"
})
print(helper.run(${JSON.stringify(scenario)}))
`;

      // 1. Default deny: MCP tools are never auto-approved by the script.
      const events: ToolEvent[] = [];
      let r = await run(makeCode("deny"), {
        caps: netCaps,
        mcpServers: servers,
        toolPolicy: { onToolEvent: (ev) => events.push(ev) },
      });
      assert(r.output.startsWith("FINAL:Error: permission denied for tool 'mcp__mock__add': requires approval"), r.output);
      assertEqual(events.length, 1);
      assertEqual(events[0].name, "mcp:mock/add");
      assertEqual(events[0].allowed, false);

      // 2. Operator approves the canonical name: the tool runs and the result goes back to the model.
      events.length = 0;
      r = await run(makeCode("allow"), {
        caps: netCaps,
        mcpServers: servers,
        toolPolicy: { approve: ["mcp:mock/add"], onToolEvent: (ev) => events.push(ev) },
      });
      assertEqual(r.output, "FINAL:5\n");
      assertEqual(events.length, 1);
      assertEqual(events[0].name, "mcp:mock/add");
      assertEqual(events[0].allowed, true);
      assert(events[0].reason.includes("--approve-tools"), events[0].reason);

      // 3. Operator deny wins even with approve-all.
      r = await run(makeCode("deny"), {
        caps: netCaps,
        mcpServers: servers,
        toolPolicy: { approve: true, deny: ["mcp:mock/add"] },
      });
      assert(r.output.includes("permission denied for tool 'mcp__mock__add'"), r.output);
      assert(r.output.includes("denied by operator policy"), r.output);

      // 4. forceAsk routes the MCP call to the host approver with canonical name and args map.
      const asked: { name: string; description: string | null; args: LumiValue[] }[] = [];
      r = await run(makeCode("ask"), {
        caps: netCaps,
        mcpServers: servers,
        toolPolicy: {
          forceAsk: ["mcp:mock/add"],
          approver: async (req) => {
            asked.push(req);
            return true;
          },
        },
      });
      assertEqual(r.output, "FINAL:5\n");
      assertEqual(asked.length, 1);
      assertEqual(asked[0].name, "mcp:mock/add");
      assert(asked[0].args[0] instanceof Map && (asked[0].args[0] as any).get("a") === 2, "approver sees args map");

      // 5. Model-supplied args are validated against inputSchema before approval.
      let approverCalls = 0;
      r = await run(makeCode("BADARGS"), {
        caps: netCaps,
        mcpServers: servers,
        toolPolicy: {
          approve: true,
          approver: () => {
            approverCalls++;
            return true;
          },
        },
      });
      assertEqual(
        r.output,
        "FINAL:Error: invalid arguments for tool 'mcp__mock__add': argument 'a' must be number, got string.\n",
      );
      assertEqual(approverCalls, 0, "invalid args must not reach the approver");

      // 6. MCP isError results are returned to the model as errors.
      r = await run(makeCode("FAILTOOL"), {
        caps: netCaps,
        mcpServers: servers,
        toolPolicy: { approve: true },
      });
      assertEqual(r.output, "FINAL:Error: tool failed deliberately\n");
    },
  );
});

test("CLI: --mcp opt-in, MCP approval via --approve-tools, and trace output", async () => {
  const bin = path.join(ROOT, "bin", "tsumu.ts");
  const cli = (args: string[], input?: string) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: ROOT, encoding: "utf8", input });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsumu-cli-mcp-"));
  try {
    const cfg = path.join(dir, "mcp.json");
    fs.writeFileSync(
      cfg,
      JSON.stringify({ servers: { mock: { command: process.execPath, args: [MOCK_MCP], timeout_ms: 4000 } } }),
      "utf8",
    );
    const script = path.join(dir, "use_mcp.tsumu");
    fs.writeFileSync(
      script,
      "let mock = mcp.connect('mock')\nprint(mock.server, mock.tools.length)\nprint(mock.call('add', {a: 2, b: 3}))\n",
      "utf8",
    );

    // Without --mcp, no MCP server is enabled (no config = no spawn).
    let r = cli(["run", script]);
    assertEqual(r.status, 1);
    assert(r.stderr.includes("MCP server 'mock' is not enabled."), r.stderr);
    assert(r.stderr.includes("--mcp=<file>"), r.stderr);

    // With --mcp the script may connect, but tool calls still require approval.
    r = cli([`--mcp=${cfg}`, "run", script]);
    assertEqual(r.status, 1);
    assert(r.stderr.includes("Permission denied for MCP tool 'mcp:mock/add'"), r.stderr);
    assert(r.stderr.includes("requires approval"), r.stderr);
    assert(r.stderr.includes("--approve-tools=mcp:mock/add"), r.stderr);

    // Operator approves the canonical name; trace-tools records the canonical identity.
    r = cli([`--mcp=${cfg}`, "--approve-tools=mcp:mock/add", "--trace-tools", "run", script]);
    assertEqual(r.status, 0, r.stderr);
    assertEqual(r.stdout, "mock 12\n5\n");
    assert(r.stderr.includes("[tools] ALLOW mcp:mock/add({a: 2, b: 3})"), r.stderr);
    assert(r.stderr.includes("approved by operator policy (--approve-tools)"), r.stderr);

    // Missing config file / bad flag value are reported before running the script.
    r = cli([`--mcp=${path.join(dir, "missing.json")}`, "eval", "print(1)"]);
    assertEqual(r.status, 2);
    assert(r.stderr.includes("error: cannot read MCP config"), r.stderr);
    r = cli(["--mcp", "eval", "print(1)"]);
    assertEqual(r.status, 2);
    assert(r.stderr.includes("--mcp"), r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ import / modules

const IMPORT_FIXTURES = "tests/fixtures/import";

test("imports: named, aliased, namespace, tool, closure; evaluated once; argv shared", async () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, IMPORT_FIXTURES, "main.tsumu"), "utf8");
  const r = await run(mainSrc, { filename: `${IMPORT_FIXTURES}/main.tsumu` });
  assertEqual(
    r.output,
    [
      "once init",
      "3.14 5 42 30 3.14",
      "hi Aki <tool greet>",
      "1 2 3",
      "1 2",
      "",
    ].join("\n"),
  );

  // argv is the same global list in every module.
  await expectOut('import { show_args } from "./argvmod.tsumu"\nprint(show_args())', "x,y\n", {
    filename: `${IMPORT_FIXTURES}/virtual_argv.tsumu`,
    argv: ["x", "y"],
  });

  // Paths that stay inside the entry directory are normalized and allowed.
  await expectOut(
    'import { add } from "./sub/../math.tsumu"\nprint(add(1, 2))',
    "3\n",
    { filename: `${IMPORT_FIXTURES}/virtual_normalize.tsumu` },
  );
});

test("imports: error cases — missing file/export, conflicts, specifiers, cycles, boundary", async () => {
  const at = (name: string): RunOpts => ({ filename: `${IMPORT_FIXTURES}/${name}` });

  // Missing file.
  let err = await expectRuntimeError('import { x } from "./nope.tsumu"', at("virtual_missing.tsumu"));
  assertEqual(err.message, 'Cannot load imported module "./nope.tsumu": file not found.');
  assert(err.hint?.includes("Resolved path:") ?? false, err.hint ?? "null");
  assertEqual(err.moduleInfo?.filename, `${IMPORT_FIXTURES}/virtual_missing.tsumu`);
  assertEqual(err.pos.line, 1);

  // Missing export (private helper is not exported).
  err = await expectRuntimeError('import { hidden_helper } from "./math.tsumu"', at("virtual_export.tsumu"));
  assertEqual(err.message, 'Module "./math.tsumu" does not export \'hidden_helper\'.');
  assert(err.hint?.includes("Available exports: add, double, greet, makeCounter, pi.") ?? false, err.hint ?? "null");

  // Namespace import of unknown server module still fails at load time.
  err = await expectRuntimeError('import * as m from "./absent.tsumu"', at("virtual_absent.tsumu"));
  assert(err.message.includes("file not found"), err.message);

  // Duplicate local name in one import statement.
  err = await expectRuntimeError('import { add, double as add } from "./math.tsumu"', at("virtual_dup.tsumu"));
  assertEqual(err.message, "Duplicate import name 'add' in the same import.");

  // Collision with an existing top-level binding in the same module.
  err = await expectRuntimeError(
    'import { add } from "./math.tsumu"\nimport { double as add } from "./math.tsumu"',
    at("virtual_conflict.tsumu"),
  );
  assertEqual(err.message, "Import name 'add' conflicts with an existing binding.");
  assert(err.hint?.includes("'as'") ?? false, err.hint ?? "null");

  // Specifier validation.
  err = await expectRuntimeError('import { add } from "math.tsumu"', at("virtual_spec1.tsumu"));
  assert(err.message.includes('must be a relative path starting with "./" or "../"'), err.message);
  err = await expectRuntimeError('import { add } from "./math.js"', at("virtual_spec2.tsumu"));
  assert(err.message.includes('must end with ".tsumu"'), err.message);

  // Circular imports report the whole chain.
  err = await expectRuntimeError('import { a_value } from "./cycle_a.tsumu"', at("virtual_cycle.tsumu"));
  assert(
    err.message.includes(
      "Circular import detected: tests/fixtures/import/cycle_a.tsumu -> tests/fixtures/import/cycle_b.tsumu -> tests/fixtures/import/cycle_a.tsumu.",
    ),
    err.message,
  );
  assert(err.hint?.includes("Break the cycle") ?? false, err.hint ?? "null");
  assertEqual(err.moduleInfo?.filename, `${IMPORT_FIXTURES}/cycle_b.tsumu`);

  // Import outside the entry directory is denied by default.
  const outsideImport = 'import { outside_value } from "../import_outside/outside.tsumu"\nprint(outside_value)';
  err = await expectRuntimeError(outsideImport, at("virtual_boundary.tsumu"));
  assert(err.message.includes('Import denied: "../import_outside/outside.tsumu"'), err.message);
  assert(err.message.includes("outside the entry directory"), err.message);
  assert(err.hint?.includes("--allow-read=<path>") ?? false, err.hint ?? "null");
  assertEqual(err.moduleInfo?.filename, `${IMPORT_FIXTURES}/virtual_boundary.tsumu`);

  // ...but an explicit --allow-read grant (caps.read) permits it.
  await expectOut(outsideImport, "99\n", {
    filename: `${IMPORT_FIXTURES}/virtual_boundary_allowed.tsumu`,
    caps: { read: ["tests/fixtures/import_outside"] },
  });

  // import/export are only allowed at the top level.
  let sErr = await expectSyntaxError('if true {\n  import { add } from "./math.tsumu"\n}');
  assert(sErr.message.includes("'import' is only allowed at the top level of a module."), sErr.message);
  sErr = await expectSyntaxError("fn f() {\n  export let x = 1\n}");
  assert(sErr.message.includes("'export' is only allowed at the top level of a module."), sErr.message);
  sErr = await expectSyntaxError("export 1");
  assert(sErr.message.includes("Expected 'fn', 'let', or 'tool' after 'export'"), sErr.message);
  sErr = await expectSyntaxError('import { add } "./math.tsumu"');
  assert(sErr.message.includes("Expected 'from'"), sErr.message);
  sErr = await expectSyntaxError('import * from "./math.tsumu"');
  assert(sErr.message.includes("Expected 'as' after 'import *'"), sErr.message);
});

test("imports: diagnostics include the import chain for runtime and syntax errors", async () => {
  // Runtime error inside an imported module function.
  const mainName = `${IMPORT_FIXTURES}/err_main.tsumu`;
  const mainSrc = 'import { boom } from "./err.tsumu"\nprint(boom(0))\n';
  const err = await expectRuntimeError(mainSrc, { filename: mainName });
  assertEqual(err.message, "Division by zero.");
  assertEqual(err.moduleInfo?.filename, `${IMPORT_FIXTURES}/err.tsumu`);
  assertEqual(err.importTrace.length, 1);
  assertEqual(err.importTrace[0].filename, mainName);
  assertEqual(err.importTrace[0].specifier, "./err.tsumu");
  assertEqual(err.importTrace[0].pos.line, 1);
  assertEqual(err.frames.map((f) => f.name), ["boom"]);
  assertEqual(err.frames[0].filename, mainName);
  const formatted = formatRuntimeError(err, mainSrc, mainName);
  assert(formatted.includes(`--> ${IMPORT_FIXTURES}/err.tsumu:2:12`), formatted);
  assert(formatted.includes("hint: Check that the right-hand side is not 0."), formatted);
  assert(formatted.includes(`imported from ${mainName}:1:1 ("./err.tsumu")`), formatted);
  assert(formatted.includes(`at boom (${mainName}:2:7)`), formatted);

  // Syntax error inside an imported module.
  const badMain = `${IMPORT_FIXTURES}/bad_main.tsumu`;
  const badMainSrc = 'import { broken } from "./bad.tsumu"\nprint(1)\n';
  const sErr = await expectSyntaxError(badMainSrc, { filename: badMain });
  assertEqual(sErr.moduleInfo?.filename, `${IMPORT_FIXTURES}/bad.tsumu`);
  assertEqual(sErr.importTrace.length, 1);
  assertEqual(sErr.importTrace[0].filename, badMain);
  const sFormatted = formatSyntaxError(sErr, badMainSrc, badMain);
  assert(sFormatted.includes(`--> ${IMPORT_FIXTURES}/bad.tsumu:1:`), sFormatted);
  assert(sFormatted.includes(`imported from ${badMain}:1:1 ("./bad.tsumu")`), sFormatted);
});

test("imports: imported tool works in an agent", async () => {
  await withServer(
    (req, index) => {
      const body = req.json;
      if (index === 0) {
        const greet = body.tools.find((t: any) => t.function && t.function.name === "greet");
        assert(greet, "greet tool missing from tools");
        assertEqual(greet.function.description, "Greet someone by name.");
        assertEqual(greet.function.parameters, {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
        });
        return {
          json: {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "c1", type: "function", function: { name: "greet", arguments: '{"name":"Bob"}' } },
                  ],
                },
              },
            ],
          },
        };
      }
      const last = body.messages[body.messages.length - 1];
      assertEqual(last.role, "tool");
      assertEqual(last.content, "hi Bob");
      return { json: { choices: [{ message: { role: "assistant", content: "Done." } }] } };
    },
    async (baseUrl) => {
      const code = `import { greet } from "./math.tsumu"
let assistant = agent({
  instructions: "Greet.",
  tools: [greet],
  auto_tools: [greet],
  base_url: ${JSON.stringify(baseUrl + "/v1")},
  api_key: "k",
  model: "mock"
})
print(assistant.run("Say hi to Bob"))
`;
      await expectOut(code, "Done.\n", {
        filename: `${IMPORT_FIXTURES}/virtual_agent.tsumu`,
        caps: { net: ["127.0.0.1"] },
      });
    },
  );
});

test("imports: CLI execution and REPL support (module cache across lines)", async () => {
  const bin = path.join(ROOT, "bin", "tsumu.ts");
  const cli = (args: string[], input?: string) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: ROOT, encoding: "utf8", input });

  let r = cli(["run", `${IMPORT_FIXTURES}/main.tsumu`]);
  assertEqual(r.status, 0, r.stderr);
  assertEqual(
    r.stdout,
    ["once init", "3.14 5 42 30 3.14", "hi Aki <tool greet>", "1 2 3", "1 2", ""].join("\n"),
  );

  // REPL: import works relative to the cwd, and a module is evaluated only once.
  const replInput = [
    'import { add, pi } from "./tests/fixtures/import/math.tsumu"',
    "add(2, 3)",
    "pi",
    'import { value } from "./tests/fixtures/import/once.tsumu"',
    'import { value as v2 } from "./tests/fixtures/import/once.tsumu"',
    "v2",
    ":quit",
    "",
  ].join("\n");
  r = cli(["repl"], replInput);
  assertEqual(r.status, 0, r.stderr);
  assertEqual(r.stdout, "5\n3.14\nonce init\n1\n");
});

// -------------------------------------------------- end-to-end example (imports + AI)

test("example: CSV + LLM summary CLI is split across imported modules", async () => {
  let capturedPrompt = "";
  await withServer(
    (req) => {
      const body = req.json;
      const last = body.messages[body.messages.length - 1];
      capturedPrompt = String(last.content);
      return {
        json: { choices: [{ message: { role: "assistant", content: "Tokyoが最大。次はOsakaの改善。" } }] },
      };
    },
    async (baseUrl) => {
      const code = `import { parse_csv, summarize, format_report } from "./examples/csv_report/csv.tsumu"
import { summarize_with_ai } from "./examples/csv_report/ai_summary.tsumu"

let csv = 'date,region,amount\\n2026-12-01,Tokyo,100\\n2026-12-01,Osaka,50\\n2026-12-02,"Tokyo, ""East""",25'
let rows = parse_csv(csv)
print(rows.length, rows[2].region)
let report = format_report("region", "amount", rows.length, summarize(rows, "region", "amount"))
print(report)
let ai = summarize_with_ai(report, {base_url: ${JSON.stringify(baseUrl + "/v1")}, api_key: "k", model: "mock"})
print(ai)
`;
      const r = await run(code, { filename: "virtual_csv_test.tsumu", caps: { net: ["127.0.0.1"] } });
      assertEqual(
        r.output,
        [
          '3 Tokyo, "East"',
          "rows: 3",
          "by region (amount):",
          "1. Tokyo: 100",
          "2. Osaka: 50",
          '3. Tokyo, "East": 25',
          "total: 175",
          "Tokyoが最大。次はOsakaの改善。",
          "",
        ].join("\n"),
      );
      assert(capturedPrompt.includes("rows: 3"), "prompt should include the report");
      assert(capturedPrompt.includes("Tokyo: 100"), "prompt should include totals");
      assert(capturedPrompt.includes("データアナリスト"), "prompt should use the template");
    },
  );

  const bin = path.join(ROOT, "bin", "tsumu.ts");
  const cli = (args: string[]) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: ROOT, encoding: "utf8" });

  // CSV reading is still capability-gated even though the modules themselves are imported freely.
  let r = cli(["run", "examples/csv_report/main.tsumu", "examples/csv_report/sales.csv"]);
  assertEqual(r.status, 1);
  assert(r.stderr.includes("Permission denied: reading 'examples/csv_report/sales.csv'"), r.stderr);

  r = cli([
    "--allow-read=examples/csv_report/sales.csv",
    "run",
    "examples/csv_report/main.tsumu",
    "examples/csv_report/sales.csv",
  ]);
  assertEqual(r.status, 0, r.stderr);
  assertEqual(
    r.stdout,
    [
      "rows: 8",
      "by region (amount):",
      "1. Tokyo: 48600",
      "2. Osaka: 36200",
      "3. Fukuoka: 29800",
      "4. Sapporo: 4800",
      "total: 119400",
      "",
    ].join("\n"),
  );
});

// ------------------------------------------------------------------ runner

let failed = 0;
let passed = 0;
const started = Date.now();
for (const t of tests) {
  try {
    await t.fn();
    passed++;
    console.log(`ok   - ${t.name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL - ${t.name}`);
    const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
    console.error(
      msg
        .split("\n")
        .map((line) => "       " + line)
        .join("\n"),
    );
  }
}
const elapsed = Date.now() - started;
console.log(`\n${passed} passed, ${failed} failed (${elapsed} ms)`);
process.exitCode = failed > 0 ? 1 : 0;
