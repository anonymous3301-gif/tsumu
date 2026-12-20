// Minimal stdio MCP server used by examples/mcp_agent.tsumu.
// Tools: add(a, b) and multiply(a, b). JSON-RPC 2.0, newline-delimited.

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      // ignore malformed input
    }
  }
});

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

const TOOLS = [
  {
    name: "add",
    description: "Add two numbers and return the exact sum.",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
  {
    name: "multiply",
    description: "Multiply two numbers and return the exact product.",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
];

function handle(msg) {
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "tsumu-example-math", version: "1.0.0" },
    });
    return;
  }
  if (msg.method === "tools/list") {
    reply(msg.id, { tools: TOOLS });
    return;
  }
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params || {};
    if (name === "add" && typeof args.a === "number" && typeof args.b === "number") {
      reply(msg.id, { content: [{ type: "text", text: String(args.a + args.b) }] });
    } else if (name === "multiply" && typeof args.a === "number" && typeof args.b === "number") {
      reply(msg.id, { content: [{ type: "text", text: String(args.a * args.b) }] });
    } else {
      reply(msg.id, {
        content: [{ type: "text", text: "Invalid tool call: " + String(name) }],
        isError: true,
      });
    }
    return;
  }
  if (typeof msg.id !== "undefined") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
}
