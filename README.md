# Tsumu — an AI-native scripting language (v0.4.0 prototype)

> A scripting language where **tools and agents are first-class**, wrapped in a default-deny capability sandbox, MCP support, and a small module system.
> Japanese README: [README.ja.md](README.ja.md)

Tsumu is a small tree-walking interpreter written in TypeScript. In the age of LLM-written code, a language needs more than pleasant syntax: it should be easy for models to generate and repair, and it should give agents safe, explicit ways to use tools. Tsumu puts those ideas in the language itself: `tool` declarations become JSON Schema, `agent(...)` runs the tool-calling loop, and nothing touches files, the network, or the environment unless the operator allows it.

```tsumu
tool add(a: number, b: number) {
  "Add two numbers."
  return a + b
}

let helper = agent({
  instructions: "You are a concise assistant. Use tools when they help.",
  tools: [add],
  auto_tools: [add]
})
print(helper.run("What is 2 + 3?"))
```

> **Naming note**: "Tsumu" is a working title. The npm package is named **`tsumu-lang`** because `tsumu` is already taken on npm, and `abshrimp/tsumu` exists on GitHub. Re-check the name and trademark before a public launch.

## Features

- **AI-native** — `tool`, `agent`, `ai.ask`, `ai.chat` built in. Argument type annotations generate JSON Schema; model-supplied arguments are validated at runtime against that schema; invalid arguments are returned to the model as errors without running the tool. Speaks the OpenAI-compatible chat completions protocol (OpenAI, Ollama, vLLM, LM Studio, …).
- **Secure by default** — file system, network/AI calls, and environment variables are denied unless the operator grants capabilities (`--allow-read`, `--allow-write`, `--allow-net`, `--allow-env`). Agent tool calls require approval unless explicitly listed in `auto_tools` or `--approve-tools`. HTTP redirects are checked hop by hop; credentials are stripped across origins.
- **MCP client (Model Context Protocol)** — stdio transport (`initialize` / `tools/list` / `tools/call`). Servers are spawned lazily, only from an operator-supplied `--mcp=config.json`, and every MCP tool call goes through the same approval pipeline under its canonical name `mcp:<server>/<tool>` (never auto-approved by `auto_tools`). Arguments are validated against the server's `inputSchema` before execution. See [docs/SECURITY.md](docs/SECURITY.md).
- **Modules** — `import { add, pi as PI } from "./math.tsumu"`, `import * as math from "./math.tsumu"`, and explicit `export let / export fn / export tool`. Modules are evaluated once and cached; cycles, missing exports, and name conflicts are reported with the import chain; imports are bounded to the entry script's directory unless `--allow-read` grants more.
- **LLM-friendly syntax** — explicit `{}` blocks, contextual keywords (you can name variables and keys `type`, `model`, `default`), a single `fn` function syntax, a small operator table, pipelines `x |> f(a)`, `??`, and clear diagnostics with code frames, hints, `Did you mean …?`, and stack traces.
- **Data-oriented** — lists, maps, strings with interpolation, `"""` multi-line strings, methods, `map/filter/reduce/sort`, JSON, HTTP, files, env, math, `sleep`, `argv`.
- **Zero runtime dependencies** — the published JS build runs on Node.js 20+; the source runs directly on Node.js 23.6+ via TypeScript type stripping.

## Install

Prebuilt JavaScript (`dist/`) runs on **Node.js 20+**. Running the TypeScript source directly needs **Node.js 23.6+** (24 recommended).

```powershell
# From source (works today)
git clone https://github.com/anonymous3301-gif/tsumu.git
cd tsumu
npm ci
npm run build
npm link                 # links the `tsumu` binary from dist/bin/tsumu.js
tsumu --version
# or: npm pack && npm install -g ./tsumu-lang-0.4.0.tgz

# Once published to npm (package name: tsumu-lang)
# npm install -g tsumu-lang
# npx -y tsumu-lang --version
```

## Quick start

```powershell
# With `tsumu` linked / installed:
tsumu run examples/tour.tsumu
tsumu run examples/pipeline.tsumu
tsumu --allow-read=examples/csv_report/sales.csv run examples/csv_report/main.tsumu examples/csv_report/sales.csv
tsumu repl
tsumu eval "print(1 + 2)"

# From the source tree (no build needed on Node 24):
node bin/tsumu.ts run examples/tour.tsumu
node tests/run.ts        # 50 tests
```

### 30-second tour

```tsumu
// Functions and closures
fn fib(n) {
  if n <= 1 { return n }
  return fib(n - 1) + fib(n - 2)
}
let double = fn(x) => x * 2
print(fib(10), double(21))              // 55 42

// Pipelines and methods
let total = range(1, 11)
  |> filter(fn(n) => n % 2 == 0)
  |> map(fn(n) => n * n)
  |> sum()
print("sum = {total}")                  // sum = 220

// Maps and string interpolation
let user = {name: "Aki", roles: ["admin", "editor"]}
print("{user.name}: {user.roles.join(', ')}")   // Aki: admin, editor

// Error handling
try { let _ = 1 / 0 } catch e { print(e.message) }
```

Full reference: **[docs/LANGUAGE.md](docs/LANGUAGE.md)**.

## Security by default

Nothing is reachable until the operator grants it:

| Capability | Flag | Notes |
|---|---|---|
| `file.read`, `file.exists` | `--allow-read[=paths]` | Comma-separated files/directories; canonicalized path containment |
| `file.write` | `--allow-write[=paths]` | Same |
| `http.*`, `ai.*`, `agent.run` | `--allow-net[=hosts]` | `host`, `host:port`, `*.example.com`, or a URL; redirects checked per hop |
| `env()` | `--allow-env[=names]` | Exact variable names |
| All of the above | `--allow-all` | |

Without `=value`, a flag grants everything in that category.

**Agent tool approval** — tool calls from `agent.run()` are denied unless one of these applies, in order:
`--deny-tools` (always deny) → `--ask-tools` (force approval) → `--approve-tools` / script `auto_tools` → interactive `[y/N]` prompt (TTY) or host approver → deny. MCP tools can never be auto-approved by `auto_tools`; approve them with `--approve-tools=mcp:math/add`. Use `--trace-tools` to print every decision to stderr. In the REPL, use `:approve <tool|all>` / `:revoke`.

**Module boundary** — imports must be relative `.tsumu` paths, resolved from the importing file, and are limited to the entry script's directory by default (`--allow-read` paths may also be imported). `import` itself does not need `--allow-read`; code inside modules still obeys the capability rules above.

Threat model, MCP trust boundary, residual risks (no CPU/memory limits, DNS rebinding, MCP servers run outside the sandbox, etc.): **[docs/SECURITY.md](docs/SECURITY.md)**.

## AI features

`examples/agent.tsumu` shows a tool-using agent. Network access is denied by default, so grant the AI host explicitly:

```powershell
# OpenAI (or any OpenAI-compatible endpoint)
$env:TSUMU_API_KEY = "sk-..."
tsumu --allow-net=api.openai.com run examples/agent.tsumu

# Ollama (local)
$env:TSUMU_BASE_URL = "http://localhost:11434/v1"
$env:TSUMU_MODEL = "llama3.2"
tsumu --allow-net=localhost:11434 run examples/agent.tsumu
```

| Environment variable | Meaning | Default |
|---|---|---|
| `TSUMU_BASE_URL` | OpenAI-compatible base URL | `https://api.openai.com/v1` if an API key is set, otherwise `http://localhost:11434/v1` (Ollama) |
| `TSUMU_API_KEY` | API key (`OPENAI_API_KEY` also accepted) | Not needed for local servers |
| `TSUMU_MODEL` | Model name | `gpt-4o-mini` (or `llama3.2` for local) |

`base_url`, `api_key`, `model`, `temperature`, and `max_tokens` can also be passed in the options map of `ai.ask(...)`, `ai.chat(...)`, and `agent({...})`. MCP server configs are validated before use. `agent.run()` loops over tool calls (validating arguments → approval → execution → tool result) until a final answer or `max_steps` (default 8). Tool errors, invalid JSON, argument mismatches, and permission denials are returned to the model as `Error: ...` instead of crashing.

### Real-LLM end-to-end check (optional)

```powershell
node tests/e2e-real.ts   # asks a real model to compute 21 * 2 via a Tsumu `multiply` tool
```

If no credentials are configured it skips cleanly; see Status and limitations below for what has been verified.

## MCP (Model Context Protocol)

Tsumu v0.4 implements a **stdio MCP client for tools only** (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`; resources, prompts, sampling, elicitation, Streamable HTTP, and OAuth are not implemented).

```json
{
  "servers": {
    "math": {
      "command": "node",
      "args": ["examples/mcp_math_server.mjs"],
      "timeout_ms": 10000
    }
  }
}
```

```tsumu
let math = mcp.connect("math")
print(math.tools.map(fn(t) => t.name))    // ["add", "multiply"]
print(math.call("add", {a: 2, b: 3}))     // 5 (validate → approve → tools/call)

let helper = agent({
  instructions: "Use the MCP tools for every calculation.",
  mcp: [math]
})
```

```powershell
# Direct call without an LLM
tsumu --mcp=examples/mcp.json --approve-tools=mcp:math/add --trace-tools `
  eval "let m = mcp.connect('math'); print(m.call('add', {a: 123, b: 456}))"
# stderr: [tools] ALLOW mcp:math/add({a: 123, b: 456}) — approved by operator policy (--approve-tools)

# Agent example (needs an AI endpoint; see examples/mcp_agent.tsumu)
tsumu --mcp=examples/mcp.json --approve-tools=mcp:math/add,mcp:math/multiply --allow-net=api.openai.com run examples/mcp_agent.tsumu
```

- `--mcp=<config.json>` (repeatable) is the operator's opt-in to spawn those server commands; servers start lazily on `mcp.connect(name)`. Scripts can only reference server names.
- Model-facing names are `mcp__<server>__<tool>` (sanitized, max 60 chars, collisions rejected at `agent()` creation); policy and audit names are `mcp:<server>/<tool>`.
- Child processes get a minimal environment (no API keys) unless `env` or `inherit_env: true` is configured. Timeouts (15 s startup / 30 s calls), an 8 MiB stdout line limit, a 256 KiB result cap, captured stderr tail, and process kill on `dispose()`/exit are built in.
- MCP servers are **outside** Tsumu's capability sandbox; only configure servers you trust.

## Modules

```tsumu
// math.tsumu
export let pi = 3.14
export fn add(a, b) { return a + b }
export tool greet(name: string) { "Greet someone."; return "hi " + name }

// main.tsumu
import { add, pi as PI, greet } from "./math.tsumu"
import * as math from "./math.tsumu"
print(PI, add(2, 3), math.add(10, 20), greet("Aki"))
```

- Relative `.tsumu` paths only; evaluated once and cached; cycles are detected with the full chain.
- Errors inside imported modules show that module's source and an import chain (`imported from main.tsumu:1:1 ("./math.tsumu")`); stack frames include module filenames.
- Exports are explicit; missing exports, duplicate local names, and collisions with existing bindings are errors with hints.
- Imported bindings are **value copies** at import time (not live bindings); read mutable state through exported functions.
- Works from the REPL too (cache persists until `:reset`); `argv` is shared by all modules.
- Not yet: re-exports (`export { x } from`), default exports, dynamic `import()`, packages/URLs.

## End-to-end example: CSV summary + LLM summary CLI

`examples/csv_report/` splits the logic across three modules: `csv.tsumu` (CSV parsing/aggregation), `ai_summary.tsumu` (`ai.ask` prompt), and `main.tsumu` (CLI and permissions).

```powershell
# Aggregation only: only file.read is granted (imports inside the entry directory need no --allow-read)
tsumu --allow-read=examples/csv_report/sales.csv run examples/csv_report/main.tsumu examples/csv_report/sales.csv
```

```
rows: 8
by region (amount):
1. Tokyo: 48600
2. Osaka: 36200
3. Fukuoka: 29800
4. Sapporo: 4800
total: 119400
```

Add `--ai` together with `--allow-net=api.openai.com` (or your local endpoint) to append an LLM-written summary. Run without `--allow-read` to see the default-deny permission error with a hint.

## CLI

| Command | What it does |
|---|---|
| `tsumu [options] <file.tsumu> [args...]` | Run a script (`args` become `argv`) |
| `tsumu [options] run <file> [args...]` | Same (options may also follow `run`) |
| `tsumu [options] eval "<code>"` | Evaluate code and exit |
| `tsumu [options] repl` | Interactive REPL (multi-line input, `:help`, `:approve`, `:revoke`, `:reset`, `:quit`) |
| `tsumu [options]` | REPL, or run piped stdin as a script |
| `tsumu --help` / `--version` | Help (including security/MCP options) / version |

Options: `--allow-read/write/net/env/all`, `--approve-tools`, `--ask-tools`, `--deny-tools`, `--trace-tools`, `--mcp=<config.json>`. Options go before the script (or right after `run`); everything after the script name is passed to the script as `argv`.

## Examples

| Path | Shows |
|---|---|
| `examples/tour.tsumu` | Language tour |
| `examples/pipeline.tsumu` | Data pipelines and methods |
| `examples/agent.tsumu` | Tool-using agent with `auto_tools` and approval flags |
| `examples/mcp_agent.tsumu` + `mcp_math_server.mjs` + `mcp.json` | MCP tools in an agent |
| `examples/csv_report/` | Modules + CSV aggregation + optional LLM summary + permission gating |

## Project layout

```
bin/tsumu.ts              CLI entry (TypeScript source)
src/                      lexer, parser, AST, interpreter, builtins, values,
                          capabilities, schema, mcp, ai, cli-options, cli, repl, errors
examples/                 tour / pipeline / agent / mcp_agent / csv_report
tests/run.ts              50-test suite (mock AI server, mock MCP server, fixtures)
tests/mock-mcp-server.mjs mock stdio MCP server
tests/e2e-real.ts         optional real-LLM end-to-end check
tests/fixtures/           module fixtures (import/, import_outside/)
docs/LANGUAGE.md          language reference
docs/SECURITY.md          threat model, capabilities, approvals, MCP, import boundary, limitations
docs/DESIGN.md            design principles and strategy notes (Japanese)
dist/                     compiled JavaScript (generated by `npm run build`)
.github/workflows/ci.yml  CI: Linux/Windows/macOS × Node 24 + Node 20 compat smoke job
CHANGELOG.md / LICENSE (MIT)
```

## Development

- Source execution / tests require **Node.js 23.6+** (Node 24 recommended; TypeScript runs via type stripping).
- `npm test` → 50 tests; `npm run typecheck` → `tsc --noEmit`; `npm run build` → `dist/` JavaScript for Node 20+; `npm run e2e` → optional real-LLM check (skips without credentials); `npm run tour`, `npm run demo:csv`, `npm run demo:mcp`.
- `npm pack` builds via `prepack`; the tarball contains `dist/`, `examples/`, and key docs.

## Status and limitations (v0.4.0 prototype)

Implemented: dynamic scripting core, functions/closures, control flow, lists/maps/strings and methods, pipelines, JSON/math/HTTP/file/env, diagnostics with hints/import chains/stack traces, tool & agent runtime with JSON Schema validation, capability sandbox (default deny), tool approval pipeline with audit trace, MCP stdio tools client, modules (import/export/cache/cycle detection/REPL), CSV + LLM example, CLI/REPL, 50 tests.

Not yet implemented / limits:

- Package manager; classes/structs/enums; re-exports, default exports, dynamic `import()`, package/URL imports; imported bindings are value copies.
- Static type checking (annotations are for tool schemas and agent-time argument validation only; nested schema validation is a practical subset; unsupported JSON Schema keywords are ignored).
- Sandbox hardening: no CPU/memory/cost limits, no DNS rebinding/IP filtering, capabilities are process-wide (not per tool). MCP server processes run outside Tsumu's capability sandbox; configure only trusted servers.
- Real-LLM e2e has **not** been run in the development environment yet (no API key or Ollama model was available there). `tests/e2e-real.ts` is ready and skips cleanly without credentials; run it once with your own key or local model before relying on live-provider behavior. MCP+LLM e2e, MCP resources/prompts/sampling/elicitation/Streamable HTTP/OAuth, and MCP server generation are future work.
- AI: no streaming, retry config, structured output, conversation persistence, context management, parallel tool execution (multiple calls in one message run sequentially), trace/eval tooling.
- No regex, `finally`, default/variadic arguments, spread, `?.`, ternary, bitwise ops; no bytecode VM/JIT, WASM/JS target, native compilation; limited REPL history/completion/formatter/editor integration.
- Name is provisional; trademark check pending. Package name is `tsumu-lang` (npm `tsumu` taken).

## Roadmap

- v0.5+: run real-LLM e2e (Tsumu + MCP), build an agent/tool-focused evaluation harness, JavaScript/WASM target experiments, package/re-export support, resource limits and per-tool capabilities, public site/playground, 1.0 spec freeze.
- See [docs/DESIGN.md](docs/DESIGN.md) for the design rationale and adoption strategy.

## License

MIT © 2026 Tsumu contributors. See [LICENSE](LICENSE).
