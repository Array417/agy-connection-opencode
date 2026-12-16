/**
 * agy only lists MCP tool names in its prompt and normally reads each schema
 * with its own read_file. The bridge agent has no read_file, so the schemas
 * are put in the system prompt instead.
 */
export function toolSchemaSection(tools: { name: string; description: string; inputSchema: unknown }[]): string {
  if (!tools.length) return "";
  const lines = tools.map((t) => `### ${t.name}\n${t.description.trim()}\nArguments (JSON Schema): ${JSON.stringify(t.inputSchema)}`);
  return [
    "# Tools from the `opencode` MCP server",
    "Call these with call_mcp_tool using the exact OpenCode MCP server name below. Their full argument schemas are below; you do not need to read them from disk.",
    "",
    lines.join("\n\n"),
  ].join("\n");
}
