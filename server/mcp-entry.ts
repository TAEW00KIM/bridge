import path from "node:path";

/**
 * The built MCP server the agents are given. While the app is being replaced the tests run before the new build is in
 * place, so scripts/install-app.mjs points them at it; otherwise they would try the new code with the old tools.
 */
export function mcpEntry(): string {
  return path.resolve(process.cwd(), process.env.BRIDGE_DIST_SERVER_DIR || "dist-server", "mcp-bridge.mjs");
}
