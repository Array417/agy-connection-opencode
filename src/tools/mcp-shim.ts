#!/usr/bin/env node
// Stdio MCP server that agy launches. It exposes OpenCode's tools (read from
// AGY_BRIDGE_TOOLS) and relays every tools/call to the bridge over a unix
// socket, where the call is held until OpenCode has run the tool.
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { JsonRpcPeer } from "../agy/jsonrpc.js";

const tools = JSON.parse(readFileSync(process.env.AGY_BRIDGE_TOOLS!, "utf8"));
const sessionKey = process.env.AGY_BRIDGE_SESSION!;
const token = process.env.AGY_BRIDGE_TOKEN;
if (!token) throw new Error("missing MCP bridge token");

const sock = connect(process.env.AGY_BRIDGE_SOCKET!);
const bridge = new JsonRpcPeer(sock, sock);
const mcp = new JsonRpcPeer(process.stdin, process.stdout);

mcp.onRequest("initialize", (p) => ({
  protocolVersion: p?.protocolVersion ?? "2025-06-18",
  capabilities: { tools: {} },
  serverInfo: { name: "opencode", version: "0.1.0" },
}));
mcp.onRequest("ping", () => ({}));
mcp.onRequest("tools/list", () => ({ tools }));
mcp.onRequest("tools/call", (p) =>
  bridge.request("call", { sessionKey, token, name: p.name, arguments: p.arguments ?? {} }));
mcp.onNotification("notifications/initialized", () => {});

sock.on("close", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
