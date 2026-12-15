#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createServer } from "./tools.js";

// stdout carries the MCP protocol; diagnostics go to stderr only.
try {
  const config = loadConfig();
  const server = createServer(config);
  await server.connect(new StdioServerTransport());
  console.error(`controld-mcp ready (${config.writeToken ? "read + write" : "read-only"})`);
} catch (err) {
  console.error(`controld-mcp failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
