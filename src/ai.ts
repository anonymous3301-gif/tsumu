// AI runtime for Tsumu: OpenAI-compatible chat completions and tool-using agents.
// Works with OpenAI (or any compatible endpoint) and local servers such as Ollama.

import { LumiRuntimeError } from "./errors.ts";
import {
  BuiltinFunction,
  LumiFunction,
  fromPlainValue,
  toDisplay,
  toPlainValue,
  typeName,
} from "./values.ts";
import type { BuiltinContext, LumiMap, LumiValue } from "./values.ts";
import { validateToolArgumentsSchema } from "./schema.ts";
import { McpError, getMcpConnection, mcpCanonicalName, mcpExposedName } from "./mcp.ts";
import type { McpConnection, McpToolInfo } from "./mcp.ts";

interface ChatMessage {
  role: string;
  content?: string | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

interface CompletionRequest {
  messages: ChatMessage[];
  tools?: unknown[];
  temperature?: number;
  max_tokens?: number;
}

// ------------------------------------------------------------------ helpers

function arity(
  name: string,
  args: LumiValue[],
  min: number,
  max: number,
  ctx: BuiltinContext,
): void {
  if (args.length < min || args.length > max) {
    const expected =
      min === max
        ? `${min} argument${min === 1 ? "" : "s"}`
        : `${min} to ${max} arguments`;
    throw ctx.error(`${name}() expects ${expected}, got ${args.length}.`);
  }
}

function optString(map: LumiMap, key: string, ctx: BuiltinContext): string | undefined {
  if (!map.has(key)) return undefined;
  const v = map.get(key);
  if (v === null || v === undefined) return undefined;
  if (typeof v !== "string") {
    throw ctx.error(`Option '${key}' must be a string, got ${typeName(v)}.`);
  }
  return v;
}

function optNumber(map: LumiMap, key: string, ctx: BuiltinContext): number | undefined {
  if (!map.has(key)) return undefined;
  const v = map.get(key);
  if (v === null || v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw ctx.error(`Option '${key}' must be a number, got ${typeName(v)}.`);
  }
  return v;
}

function readOptions(v: LumiValue | undefined, ctx: BuiltinContext, fnName: string): LumiMap | null {
  if (v === undefined || v === null) return null;
  if (!(v instanceof Map)) {
    throw ctx.error(`${fnName} options must be a map, got ${typeName(v)}.`);
  }
  return v;
}

function extractContent(message: any): string {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((part: any) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .join("");
  }
  return c == null ? "" : String(c);
}

// ------------------------------------------------------------ configuration

function resolveConfig(opts: LumiMap | null, ctx: BuiltinContext): AiConfig {
  const env = process.env;
  const optBase = opts ? optString(opts, "base_url", ctx) : undefined;
  const optKey = opts ? optString(opts, "api_key", ctx) : undefined;
  const optModel = opts ? optString(opts, "model", ctx) : undefined;

  let baseUrl: string | undefined = optBase ?? env.TSUMU_BASE_URL;
  let apiKey: string | undefined = optKey ?? env.TSUMU_API_KEY ?? env.OPENAI_API_KEY;

  if (!baseUrl) {
    baseUrl = apiKey ? "https://api.openai.com/v1" : "http://localhost:11434/v1";
  }
  const normalized = baseUrl.replace(/\/+$/, "");
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(normalized);

  if (!apiKey) {
    if (isLocal) {
      apiKey = "";
    } else {
      throw ctx.error(
        "No API key is configured for AI calls.",
        "Set TSUMU_API_KEY (or OPENAI_API_KEY), or point TSUMU_BASE_URL at a local OpenAI-compatible server such as Ollama (for example http://localhost:11434/v1).",
      );
    }
  }

  const model = optModel ?? env.TSUMU_MODEL ?? (isLocal ? "llama3.2" : "gpt-4o-mini");
  return { baseUrl: normalized, apiKey: apiKey ?? "", model };
}

async function chatCompletion(
  cfg: AiConfig,
  req: CompletionRequest,
  ctx: BuiltinContext,
  apiName: string,
): Promise<any> {
  const url = `${cfg.baseUrl}/chat/completions`;
  const netDenial = ctx.caps.checkNet(url);
  if (netDenial) throw ctx.error(netDenial.message, netDenial.hint);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cfg.apiKey !== "") headers.authorization = `Bearer ${cfg.apiKey}`;

  const payload: Record<string, unknown> = { model: cfg.model, messages: req.messages };
  if (req.tools && req.tools.length > 0) payload.tools = req.tools;
  if (req.temperature !== undefined) payload.temperature = req.temperature;
  if (req.max_tokens !== undefined) payload.max_tokens = req.max_tokens;

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw ctx.error(
      `${apiName}: could not reach the AI server at ${cfg.baseUrl} (${msg}).`,
      "Check TSUMU_BASE_URL and your network. For a local Ollama server: set TSUMU_BASE_URL=http://localhost:11434/v1 and TSUMU_MODEL to an installed model.",
    );
  }

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location") ?? "(no Location header)";
    throw ctx.error(
      `${apiName}: the AI server redirected the request (HTTP ${res.status} to ${location}).`,
      "Tsumu does not follow redirects for AI API calls. Set TSUMU_BASE_URL / base_url directly to the final endpoint URL.",
    );
  }

  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    // left as null; handled below
  }
  const snippet = text.length > 400 ? text.slice(0, 400) + "..." : text;

  if (!res.ok) {
    let apiMsg: string | null = null;
    if (data && typeof data === "object") {
      if (data.error && typeof data.error.message === "string") apiMsg = data.error.message;
      else if (typeof data.message === "string") apiMsg = data.message;
    }
    let hint: string | undefined;
    if (res.status === 401 || res.status === 403) {
      hint = "Check your API key (TSUMU_API_KEY or OPENAI_API_KEY).";
    } else if (res.status === 404) {
      hint = "Check TSUMU_MODEL and TSUMU_BASE_URL (some servers expect the base URL to end with /v1).";
    } else if (res.status === 429) {
      hint = "Rate limited or out of quota — wait and retry.";
    }
    throw ctx.error(
      `${apiName} failed (HTTP ${res.status}): ${apiMsg ?? (snippet || "(empty response body)")}`,
      hint,
    );
  }

  if (!data || typeof data !== "object") {
    throw ctx.error(
      `${apiName}: the AI server returned a non-JSON response: ${snippet || "(empty response)"}`,
    );
  }
  const message = data.choices && data.choices[0] && data.choices[0].message;
  if (!message || typeof message !== "object") {
    throw ctx.error(
      `${apiName}: unexpected response from the AI server (missing choices[0].message): ${snippet}`,
    );
  }
  return message;
}

// ------------------------------------------------------------------ ai.ask / ai.chat

const askFn = new BuiltinFunction("ai.ask", async (args, ctx) => {
  arity("ai.ask", args, 1, 2, ctx);
  const prompt = args[0];
  if (typeof prompt !== "string") {
    throw ctx.error(`ai.ask() expects the prompt to be a string, got ${typeName(prompt)}.`);
  }
  const opts = readOptions(args[1], ctx, "ai.ask()");
  const cfg = resolveConfig(opts, ctx);
  const system = opts ? optString(opts, "system", ctx) : undefined;
  const temperature = opts ? optNumber(opts, "temperature", ctx) : undefined;
  const maxTokens = opts ? optNumber(opts, "max_tokens", ctx) : undefined;

  const messages: ChatMessage[] = [];
  if (system !== undefined) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });

  const msg = await chatCompletion(
    cfg,
    { messages, temperature, max_tokens: maxTokens },
    ctx,
    "ai.ask",
  );
  return extractContent(msg);
});

const chatFn = new BuiltinFunction("ai.chat", async (args, ctx) => {
  arity("ai.chat", args, 1, 2, ctx);
  const rawMessages = args[0];
  if (!Array.isArray(rawMessages)) {
    throw ctx.error(
      `ai.chat() expects a list of message maps, got ${typeName(rawMessages)}.`,
      'Example: [{"role": "user", "content": "Hello"}]',
    );
  }
  const opts = readOptions(args[1], ctx, "ai.chat()");
  const cfg = resolveConfig(opts, ctx);
  const system = opts ? optString(opts, "system", ctx) : undefined;
  const temperature = opts ? optNumber(opts, "temperature", ctx) : undefined;
  const maxTokens = opts ? optNumber(opts, "max_tokens", ctx) : undefined;

  const messages: ChatMessage[] = [];
  if (system !== undefined) messages.push({ role: "system", content: system });
  for (let idx = 0; idx < rawMessages.length; idx++) {
    const item = rawMessages[idx];
    if (!(item instanceof Map)) {
      throw ctx.error(
        `ai.chat() message at index ${idx} must be a map, got ${typeName(item)}.`,
      );
    }
    const role = item.get("role");
    if (typeof role !== "string") {
      throw ctx.error(`ai.chat() message at index ${idx} needs a string 'role'.`);
    }
    const content = item.get("content");
    if (content !== undefined && content !== null && typeof content !== "string") {
      throw ctx.error(`ai.chat() message at index ${idx} needs string 'content'.`);
    }
    messages.push({ role, content: content == null ? "" : content });
  }
  if (messages.length === 0) {
    throw ctx.error("ai.chat() needs at least one message.");
  }

  const msg = await chatCompletion(
    cfg,
    { messages, temperature, max_tokens: maxTokens },
    ctx,
    "ai.chat",
  );
  return extractContent(msg);
});

// -------------------------------------------------------------------- agents

interface AgentSpec {
  instructions: string | null;
  tools: LumiFunction[];
  /** MCP tools from handles passed via agent({ mcp: [handle, ...] }). Never auto-approved by auto_tools. */
  mcpTools: AgentMcpTool[];
  maxSteps: number;
  /** Tool names that may run without human approval (declared by the script author). */
  autoTools: string[];
}

interface AgentMcpTool {
  connection: McpConnection;
  tool: McpToolInfo;
  canonicalName: string; // "mcp:<server>/<tool>" — policy & audit identity
  exposedName: string; // "mcp__<server>__<tool>" — model-facing function name
}

function toolSchema(t: LumiFunction): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of t.params) {
    let schema: Record<string, unknown>;
    switch (p.type) {
      case "string":
        schema = { type: "string" };
        break;
      case "number":
        schema = { type: "number" };
        break;
      case "bool":
        schema = { type: "boolean" };
        break;
      case "list":
        schema = { type: "array", items: {} };
        break;
      case "map":
        schema = { type: "object" };
        break;
      default:
        schema = {}; // any / unannotated
    }
    properties[p.name] = schema;
    required.push(p.name);
  }
  return { type: "object", properties, required };
}

function readMaxSteps(map: LumiMap, ctx: BuiltinContext, fallback: number): number {
  if (!map.has("max_steps")) return fallback;
  const v = map.get("max_steps");
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 64) {
    throw ctx.error("agent option 'max_steps' must be an integer between 1 and 64.");
  }
  return v;
}

function parseAgentSpec(configValue: LumiValue, ctx: BuiltinContext): AgentSpec {
  if (!(configValue instanceof Map)) {
    throw ctx.error(
      `agent() expects a config map, got ${typeName(configValue)}.`,
      'Example: agent({model: "...", instructions: "...", tools: [my_tool]})',
    );
  }
  const instructions =
    optString(configValue, "instructions", ctx) ?? optString(configValue, "system", ctx) ?? null;

  const rawTools = configValue.get("tools");
  const tools: LumiFunction[] = [];
  if (rawTools !== undefined && rawTools !== null) {
    if (!Array.isArray(rawTools)) {
      throw ctx.error(
        `agent option 'tools' must be a list of tool functions, got ${typeName(rawTools)}.`,
        "Example: tools: [get_weather, search]",
      );
    }
    const seen = new Set<string>();
    for (const item of rawTools) {
      if (!(item instanceof LumiFunction)) {
        throw ctx.error(
          `Each entry in agent 'tools' must be a function declared with 'tool', got ${typeName(item)}.`,
          'Only functions declared with \'tool name(...) { "description"; ... }\' can be given to an agent.',
        );
      }
      if (!item.isTool) {
        throw ctx.error(
          `Agent tool '${item.name ?? "<anonymous>"}' must be declared with 'tool', not 'fn'.`,
          'Use: tool my_tool(arg: string) { "What it does."; ... }',
        );
      }
      const name = item.name ?? "";
      if (seen.has(name)) {
        throw ctx.error(`Duplicate tool name '${name}' in the agent config.`);
      }
      seen.add(name);
      tools.push(item);
    }
  }
  // auto_tools: tool functions the script author considers safe to run without asking.
  // This never overrides operator policy (--deny-tools / --ask-tools / capabilities).
  const autoTools: string[] = [];
  const rawAuto = configValue.get("auto_tools");
  if (rawAuto !== undefined && rawAuto !== null) {
    if (!Array.isArray(rawAuto)) {
      throw ctx.error(
        `agent option 'auto_tools' must be a list of tool functions, got ${typeName(rawAuto)}.`,
        "Example: auto_tools: [add, get_weather] — only list tools that are safe to run without human approval.",
      );
    }
    const toolNames = new Set(tools.map((t) => t.name ?? ""));
    for (const item of rawAuto) {
      if (!(item instanceof LumiFunction) || !item.isTool) {
        throw ctx.error(
          `Entries in agent 'auto_tools' must be tool functions declared with 'tool', got ${typeName(item)}.`,
          "Reference the tools directly: auto_tools: [add, get_weather].",
        );
      }
      const name = item.name ?? "";
      if (!toolNames.has(name)) {
        throw ctx.error(
          `auto_tools contains tool '${name}', which is not in the agent's 'tools' list.`,
          toolNames.size > 0
            ? `Declared tools: ${[...toolNames].join(", ")}.`
            : "Declare tools in the 'tools' option first.",
        );
      }
      if (!autoTools.includes(name)) autoTools.push(name);
    }
  }
  // mcp: list of client handles returned by mcp.connect(). All tools from these servers are
  // exposed to the model, but they are never auto-approved by auto_tools (operator approval only).
  const mcpTools: AgentMcpTool[] = [];
  const rawMcp = configValue.get("mcp");
  if (rawMcp !== undefined && rawMcp !== null) {
    if (!Array.isArray(rawMcp)) {
      throw ctx.error(
        `agent option 'mcp' must be a list of MCP client handles from mcp.connect(), got ${typeName(rawMcp)}.`,
        "Example: let fs = mcp.connect('files')\nagent({ mcp: [fs], ... })",
      );
    }
    const seenServers = new Set<string>();
    const usedExposed = new Set<string>(tools.map((t) => t.name ?? ""));
    for (const item of rawMcp) {
      const conn = getMcpConnection(item);
      if (!conn) {
        throw ctx.error(
          `Each entry in agent 'mcp' must be a client handle returned by mcp.connect(), got ${typeName(item)}.`,
          "Use: let client = mcp.connect('server_name') then agent({ mcp: [client] })",
        );
      }
      if (!conn.isAlive()) {
        throw ctx.error(
          `MCP server '${conn.name}' is not running.`,
          `Call mcp.connect('${conn.name}') again before creating the agent.`,
        );
      }
      if (seenServers.has(conn.name)) continue;
      seenServers.add(conn.name);
      for (const tool of conn.tools) {
        const exposed = mcpExposedName(conn.name, tool.name);
        if (usedExposed.has(exposed)) {
          throw ctx.error(
            `MCP tool name collision: '${exposed}' (${mcpCanonicalName(conn.name, tool.name)}) conflicts with another tool in this agent.`,
            "Rename the conflicting Tsumu tool or use a different MCP server.",
          );
        }
        usedExposed.add(exposed);
        mcpTools.push({
          connection: conn,
          tool,
          canonicalName: mcpCanonicalName(conn.name, tool.name),
          exposedName: exposed,
        });
      }
    }
  }

  const maxSteps = readMaxSteps(configValue, ctx, 8);
  return { instructions, tools, mcpTools, maxSteps, autoTools };
}

async function runAgentLoop(
  cfg: AiConfig,
  spec: AgentSpec,
  instructions: string | null,
  temperature: number | undefined,
  maxTokens: number | undefined,
  input: string,
  ctx: BuiltinContext,
): Promise<string> {
  const schemas: unknown[] = [
    ...spec.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name ?? "",
        description: t.description ?? "",
        parameters: toolSchema(t),
      },
    })),
    ...spec.mcpTools.map((m) => ({
      type: "function",
      function: {
        name: m.exposedName,
        description: m.tool.description ?? "",
        parameters: m.tool.inputSchema ?? { type: "object" },
      },
    })),
  ];

  const messages: ChatMessage[] = [];
  if (instructions !== null && instructions !== "") {
    messages.push({ role: "system", content: instructions });
  }
  messages.push({ role: "user", content: input });

  for (let step = 0; step < spec.maxSteps; step++) {
    const msg = await chatCompletion(
      cfg,
      { messages, tools: schemas, temperature, max_tokens: maxTokens },
      ctx,
      "agent.run",
    );
    const rawCalls = msg.tool_calls;
    const toolCalls: any[] = Array.isArray(rawCalls) ? rawCalls : [];
    if (toolCalls.length === 0) {
      return extractContent(msg);
    }

    messages.push({
      role: "assistant",
      content: typeof msg.content === "string" ? msg.content : null,
      tool_calls: toolCalls,
    });

    for (let ci = 0; ci < toolCalls.length; ci++) {
      const call = toolCalls[ci];
      const callId = typeof call?.id === "string" && call.id !== "" ? call.id : `call_${step}_${ci}`;
      const fnName = typeof call?.function?.name === "string" ? call.function.name : "";
      let rawArgs = "{}";
      const argVal = call?.function?.arguments;
      if (typeof argVal === "string") rawArgs = argVal.trim() === "" ? "{}" : argVal;
      else if (argVal && typeof argVal === "object") rawArgs = JSON.stringify(argVal);

      let resultText = "";
      const tool = spec.tools.find((t) => t.name === fnName);
      const mcpTool = tool ? undefined : spec.mcpTools.find((m) => m.exposedName === fnName);
      if (!tool && !mcpTool) {
        const available =
          [...spec.tools.map((t) => t.name ?? ""), ...spec.mcpTools.map((m) => m.exposedName)].join(", ") ||
          "(none)";
        resultText = `Error: unknown tool '${fnName}'. Available tools: ${available}.`;
      } else {
        let parsedArgs: Map<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(rawArgs);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedArgs = new Map(Object.entries(parsed as Record<string, unknown>));
          } else {
            throw new Error("tool arguments must be a JSON object");
          }
        } catch (e) {
          resultText = `Error: invalid arguments for tool '${fnName}': ${e instanceof Error ? e.message : String(e)}`;
        }
        if (parsedArgs !== null) {
          const argsMap = parsedArgs;
          const rawObj = Object.fromEntries(argsMap);
          if (tool) {
            // Tsumu tool function: validate against type annotations, authorize, then call.
            const argsError = validateToolArgumentsSchema(toolSchema(tool), rawObj);
            if (argsError !== null) {
              resultText = `Error: invalid arguments for tool '${fnName}': ${argsError}.`;
            } else {
              const positional: LumiValue[] = tool.params.map((p) => fromPlainValue(argsMap.get(p.name)));
              const auth = await ctx.authorizeToolCall(
                tool.name ?? "<anonymous>",
                tool.description,
                positional,
                spec.autoTools.includes(tool.name ?? ""),
              );
              if (!auth.allowed) {
                resultText = `Error: permission denied for tool '${fnName}': ${auth.reason}.`;
              } else {
                try {
                  const result = await ctx.call(tool, positional);
                  if (typeof result === "string") {
                    resultText = result;
                  } else {
                    try {
                      resultText = JSON.stringify(toPlainValue(result));
                    } catch {
                      resultText = toDisplay(result);
                    }
                  }
                } catch (e) {
                  if (e instanceof LumiRuntimeError) resultText = `Error: ${e.message}`;
                  else throw e;
                }
              }
            }
          } else if (mcpTool) {
            // MCP tool: validate against the server's inputSchema, then run the same approval
            // pipeline. MCP tools are never auto-approved by auto_tools (operator approval only).
            const argsError = validateToolArgumentsSchema(mcpTool.tool.inputSchema, rawObj);
            if (argsError !== null) {
              resultText = `Error: invalid arguments for tool '${fnName}': ${argsError}.`;
            } else {
              const argMapLumi: LumiValue = fromPlainValue(rawObj);
              const auth = await ctx.authorizeToolCall(
                mcpTool.canonicalName,
                mcpTool.tool.description || null,
                [argMapLumi],
                false,
              );
              if (!auth.allowed) {
                resultText = `Error: permission denied for tool '${fnName}': ${auth.reason}.`;
              } else {
                try {
                  const res = await mcpTool.connection.callTool(mcpTool.tool.name, rawObj);
                  resultText = res.isError ? `Error: ${res.text}` : res.text;
                } catch (e) {
                  if (e instanceof McpError) resultText = `Error: ${e.message}`;
                  else throw e;
                }
              }
            }
          }
        }
      }
      messages.push({ role: "tool", tool_call_id: callId, content: resultText });
    }
  }

  throw ctx.error(
    `agent.run() exceeded max_steps (${spec.maxSteps}) without a final answer.`,
    "Raise max_steps in the agent config, or make the tool results clearer for the model.",
  );
}

function makeAgent(configValue: LumiValue, ctx: BuiltinContext): LumiValue {
  const spec = parseAgentSpec(configValue, ctx);
  const configMap = configValue as LumiMap;

  const runFn = new BuiltinFunction("agent.run", async (args, runCtx) => {
    arity("agent.run", args, 1, 2, runCtx);
    const input = args[0];
    if (typeof input !== "string") {
      throw runCtx.error(`agent.run() expects the input to be a string, got ${typeName(input)}.`);
    }
    const runOpts = readOptions(args[1], runCtx, "agent.run()");
    const merged: LumiMap = new Map(configMap);
    if (runOpts) {
      for (const [k, v] of runOpts) merged.set(k, v);
    }
    const cfg = resolveConfig(merged, runCtx);
    const instructions =
      optString(merged, "instructions", runCtx) ??
      optString(merged, "system", runCtx) ??
      spec.instructions;
    const temperature = optNumber(merged, "temperature", runCtx);
    const maxTokens = optNumber(merged, "max_tokens", runCtx);
    const maxSteps = readMaxSteps(merged, runCtx, spec.maxSteps);
    const runSpec: AgentSpec = {
      instructions,
      tools: spec.tools,
      mcpTools: spec.mcpTools,
      maxSteps,
      autoTools: spec.autoTools,
    };
    return await runAgentLoop(cfg, runSpec, instructions, temperature, maxTokens, input, runCtx);
  });

  const agentMap: LumiMap = new Map();
  agentMap.set("run", runFn);
  agentMap.set("tools", [...spec.tools]);
  return agentMap;
}

const agentFn = new BuiltinFunction("agent", (args, ctx) => {
  arity("agent", args, 1, 1, ctx);
  return makeAgent(args[0], ctx);
});

export function createAiModule(): { ai: LumiMap; agent: BuiltinFunction } {
  const ai: LumiMap = new Map();
  ai.set("ask", askFn);
  ai.set("chat", chatFn);
  return { ai, agent: agentFn };
}
