# Changelog

All notable changes to Tsumu are documented here. Format based on Keep a Changelog; versioning follows SemVer.

## [0.4.0] - 2026-12-20

### Added
- **Module system**: `import { a, b as c } from "./mod.tsumu"`, `import * as ns from "./mod.tsumu"`, explicit `export let` / `export fn` / `export tool`.
  - Relative `.tsumu` specifiers resolved from the importing file; top-level only; one-time evaluation with a canonical-path cache.
  - Cycle detection with the full chain; import chains (`imported from …`) and module filenames in syntax/runtime diagnostics and stack frames.
  - Boundary: entry script directory by default, `--allow-read` paths may also be imported; REPL/eval/stdin use the cwd as root.
  - REPL import support; `argv` shared across all modules.
- **End-to-end example** `examples/csv_report/`: CSV parsing/aggregation library (`csv.tsumu`), LLM summary module (`ai_summary.tsumu`), CLI entry (`main.tsumu`), sample `sales.csv`.
- **Distribution**: compiled `dist/` build via `tsc -p tsconfig.build.json` (`rewriteRelativeImportExtensions`), `prepack` build, npm package name `tsumu-lang` (npm `tsumu` was already taken), binaries `tsumu` / `tsumu-lang`, `engines.node >= 20`.
- MIT `LICENSE`, English primary `README.md` + `README.ja.md`, `CHANGELOG.md`, GitHub Actions CI (Linux/Windows/macOS × Node 24, plus Node 20 compatibility smoke job).
- npm scripts: `build`, `prepack`, `typecheck`, `test`, `e2e`, `tour`, `demo:csv`, `demo:mcp`.

### Changed
- Runtime uses a fresh module scope for file-based entry scripts; `<repl>` / `<eval>` / `<stdin>` keep using the persistent global scope.
- `formatSyntaxError` / `formatRuntimeError` render the failing module's source and the import chain.

### Tests
- 50 tests: language, diagnostics, sandbox capabilities, tool approvals, JSON Schema validator, MCP client (stdio, approvals, limits, timeouts, crashes), imports (fixtures, cache, cycles, boundary, diagnostics, REPL, imported tools), CSV+LLM example.

## [0.3.0] - 2026-12-20

### Added
- **MCP (Model Context Protocol) client** (stdio; `initialize` / `notifications/initialized` / `tools/list` with pagination / `tools/call`).
  - Operator opt-in via `--mcp=<config.json>` (repeatable) or `InterpreterOptions.mcpServers`; lazy spawn only on `mcp.connect(name)`; scripts can never choose commands/args.
  - `mcp` module: `mcp.servers()`, `mcp.connect(name)` → handle with `.server`, `.tools`, `.call(tool, args?)`, `mcp.disconnect(name)`.
  - Agent integration via `agent({ mcp: [handle] })`; model-facing names `mcp__<server>__<tool>`, policy/audit canonical name `mcp:<server>/<tool>`; never auto-approved by `auto_tools`.
  - Shared JSON Schema subset validator (`src/schema.ts`) for tool type annotations and MCP `inputSchema`, run before approval.
  - Untrusted-output hardening: request timeouts, stdout 8 MiB line/buffer limit, 256 KiB result cap, stderr tail capture, server-initiated requests answered with `-32601`, kill on `dispose()` and process exit, minimal child environment (`inherit_env` opt-in).
- `docs/SECURITY.md` sections for MCP trust boundary and residual risks; `examples/mcp_agent.tsumu`, `examples/mcp_math_server.mjs`, `examples/mcp.json`, `tests/mock-mcp-server.mjs`.
- Shared JSON Schema validation for Tsumu tool arguments (missing required arguments and type mismatches are returned to the model without running the tool).

### Changed
- Tool authorization generalized to canonical names (`authorizeToolCall`); audit events and `--trace-tools` show canonical MCP names.
- CLI `--help` lists MCP options.

### Tests
- 44 tests (JSON Schema validator, MCP config/lazy spawn, pagination/calls/approval/validation/env isolation/cleanup, timeouts/crashes/oversized stdout, agent integration, CLI `--mcp`).

## [0.2.0] - 2026-12-20

### Added
- **Capability sandbox (default deny)**: `file.read`/`file.exists` (`--allow-read`), `file.write` (`--allow-write`), `http.*` / `ai.*` / `agent.run` (`--allow-net`), `env()` (`--allow-env`), `--allow-all`; path canonicalization and containment checks; host/port/wildcard allowlists.
- **Tool approvals** for agent tool calls: default deny unless `auto_tools` (tool functions only), operator `--approve-tools`, interactive `[y/N]` prompt, host `approver`, or REPL `:approve`. `--ask-tools` forces approval; `--deny-tools` always denies; `--trace-tools` / `onToolEvent` audit decisions.
- Redirect-safe HTTP: manual redirects (max 5), per-hop host check, credential headers stripped on cross-origin redirects; AI calls refuse redirects.
- Runtime validation of model-supplied tool arguments against `tool` annotations (`Error: invalid arguments ...` without executing the tool).
- `docs/SECURITY.md` (threat model, precedence, residual risks), README/LANGUAGE updates, 7 additional security-focused tests.

### Changed
- Network, file system, environment and AI access are denied unless explicitly granted.

### Tests
- 38 tests.

## [0.1.0] - 2026-12-20

### Added
- Initial prototype: tree-walking async interpreter in TypeScript (runs directly on Node 24 via type stripping).
- Language: `let`, `fn` (block / `fn(x) => expr`), closures, recursion, `if` / `else if` / `else`, `while`, `for` (1 or 2 bindings), `try` / `catch`, `throw`, lists, maps, strings with interpolation and triple-quoted strings, pipelines `|>`, `??`, `and` / `or`, ranges, destructuring-free simple syntax, contextual keywords.
- Diagnostics: Rust-style code frames with carets, hints, `Did you mean` suggestions, stack traces.
- Standard library: collections/strings/numeric functions and methods, `json`, `math`, `http`, `file`, `env`, `sleep`, `error`, `argv`.
- AI: `tool` declarations (type annotations → JSON Schema, description string) and `agent({ tools, instructions, max_steps, ... })` tool-calling loop, `ai.ask` / `ai.chat` over OpenAI-compatible chat completions (OpenAI or Ollama).
- CLI (`run`, `eval`, `repl`, `--help`, `--version`), REPL with multi-line input, errors, `examples/tour.tsumu`, `examples/pipeline.tsumu`, `examples/agent.tsumu`.
- 31 tests including a mock OpenAI-compatible server.

[0.4.0]: https://github.com/OWNER/tsumu/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/OWNER/tsumu/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/OWNER/tsumu/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/OWNER/tsumu/releases/tag/v0.1.0
