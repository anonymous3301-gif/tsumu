// Real-LLM end-to-end check (optional; not part of `node tests/run.ts`).
//
// It asks a real OpenAI-compatible model to multiply 21 * 2 using a Tsumu tool,
// through the capability sandbox and the auto_tools approval path.
//
// OpenAI:  $env:TSUMU_API_KEY="sk-..."; node tests/e2e-real.ts
// Ollama:  $env:TSUMU_BASE_URL="http://localhost:11434/v1"; $env:TSUMU_MODEL="llama3.2"; node tests/e2e-real.ts
//
// Optional overrides: TSUMU_MODEL (OpenAI default: gpt-4o-mini), TSUMU_BASE_URL.

import { Interpreter } from "../src/interpreter.ts";
import { LumiRuntimeError } from "../src/errors.ts";
import type { ToolEvent } from "../src/values.ts";

const env = process.env;

if (!env.TSUMU_API_KEY && !env.OPENAI_API_KEY && !env.TSUMU_BASE_URL) {
  console.log(
    "[e2e] skipped: set TSUMU_API_KEY (OpenAI) or TSUMU_BASE_URL + TSUMU_MODEL (Ollama) and run again.",
  );
  process.exit(0);
}

const baseUrl =
  env.TSUMU_BASE_URL ??
  (env.TSUMU_API_KEY || env.OPENAI_API_KEY
    ? "https://api.openai.com/v1"
    : "http://localhost:11434/v1");

let netHost: string;
try {
  const u = new URL(baseUrl);
  netHost = u.port !== "" ? `${u.hostname}:${u.port}` : u.hostname;
} catch {
  console.error(`[e2e] invalid base URL: ${baseUrl}`);
  process.exit(1);
}

const source = `tool multiply(a: number, b: number) {
  "Multiply two numbers and return the exact product. Always use this tool for arithmetic."
  return a * b
}

let helper = agent({
  instructions: "You are a precise math assistant. You must call the multiply tool for any arithmetic and never compute products yourself. After the tool returns, reply with only the numeric result.",
  tools: [multiply],
  auto_tools: [multiply],
  max_steps: 6
})

print(helper.run("What is 21 * 2?"))
`;

const events: ToolEvent[] = [];
let out = "";
console.log(`[e2e] base_url=${baseUrl} model=${env.TSUMU_MODEL ?? "(default)"} net=${netHost}`);

const interp = new Interpreter({
  output: (t) => {
    out += t;
  },
  // The e2e run exercises the capability sandbox too: only the AI host is reachable.
  caps: { net: [netHost] },
  toolPolicy: {
    onToolEvent: (ev) => {
      events.push(ev);
      console.error(
        `[e2e] tool ${ev.allowed ? "allowed" : "denied"}: ${ev.name}(${ev.args.map(String).join(", ")}) — ${ev.reason}`,
      );
    },
  },
});

try {
  await interp.run(source, "e2e-real.tsumu");
} catch (e) {
  if (e instanceof LumiRuntimeError) {
    console.error(`[e2e] FAIL: ${e.message}${e.hint ? `\n  hint: ${e.hint}` : ""}`);
  } else {
    console.error(`[e2e] FAIL: ${e instanceof Error ? e.message : String(e)}`);
  }
  process.exit(1);
}

const answer = out.trim();
const usedTool = events.some((ev) => ev.allowed && ev.name === "multiply");
console.log(`[e2e] answer=${JSON.stringify(answer)} tool_called=${usedTool}`);

if (!usedTool) {
  console.error(
    "[e2e] FAIL: the model answered without calling the multiply tool. " +
      "The model/server may not support tool calling, or ignored the instruction.",
  );
  process.exit(1);
}
if (!/\b42\b/.test(answer)) {
  console.error(`[e2e] FAIL: expected 42 in the final answer, got ${JSON.stringify(answer)}`);
  process.exit(1);
}
console.log("[e2e] PASS: the real LLM called the Tsumu tool and returned 42.");
