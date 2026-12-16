import { createServer, type Server } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcPeer } from "../agy/jsonrpc.js";
import type { Session, SessionConfig } from "../agy/session.js";

export const MCP_SERVER_NAME = "opencode";
const here = dirname(fileURLToPath(import.meta.url));
let callSeq = 0;

export class McpServer {
  private server?: Server;
  private socketPath = "";
  /** Socket and tool files; created on boot, removed on shutdown. */
  private dir = "";

  constructor(
    private sessions: ReadonlyMap<string, Session>,
    private nodePath: string | undefined,
    private log: (message: string) => void,
  ) {}

  async start() {
    if (!this.server) {
      this.dir = mkdtempSync(join(tmpdir(), "agy-opencode-"));
      this.socketPath = join(this.dir, "bridge.sock");
      this.server = createServer((sock) => {
        const peer = new JsonRpcPeer(sock, sock, (m) => this.log(`[shim] ${m}`));
        peer.onRequest("call", (p) => this.onMcpCall(p));
      });
      await new Promise<void>((r) => this.server!.listen(this.socketPath, r));
    }
  }

  register(key: string, cfg: SessionConfig) {
    // One name per session, stable across resume: it is in the system prompt, and
    // changing it invalidates the provider's prompt cache. The token stays random.
    const registration = {
      serverName: `${MCP_SERVER_NAME}_${createHash("sha256").update(key).digest("hex").slice(0, 20)}`,
      socketToken: randomBytes(32).toString("hex"),
    };
    const { serverName, socketToken } = registration;
    const toolsFile = join(this.dir, `tools-${createHash("sha1").update(key).digest("hex").slice(0, 8)}-${cfg.sig}.json`);
    writeFileSync(toolsFile, JSON.stringify(cfg.tools));
    const params = {
      cwd: cfg.cwd,
      mcpServers: [{
        name: serverName,
        // Not process.execPath: inside OpenCode that is the opencode binary.
        command: this.nodePath ?? "node",
        args: [join(here, "mcp-shim.js")],
        env: [
          { name: "AGY_BRIDGE_SOCKET", value: this.socketPath },
          { name: "AGY_BRIDGE_TOOLS", value: toolsFile },
          { name: "AGY_BRIDGE_SESSION", value: key },
          { name: "AGY_BRIDGE_TOKEN", value: socketToken },
        ],
      }],
      _meta: { antigravity: { systemPrompt: { append: `${cfg.system}\n\nOpenCode MCP server for this session: ${serverName}` } } },
    };
    return { registration, params };
  }

  private onMcpCall(p: { sessionKey: string; token: string; name: string; arguments: unknown }) {
    const s = this.sessions.get(p.sessionKey);
    if (!s || s.socketToken !== p.token) throw new Error("unauthorized MCP bridge call");
    if (!s.events) throw new Error("no active turn for this session");
    if (s.cancelled || s.compacting || !s.toolNames.has(p.name)) throw new Error("tool unavailable for this turn");
    const id = `agy_${Date.now().toString(36)}_${callSeq++}`;
    const returned = s.metrics?.tool();
    return new Promise((resolve) => {
      s.held.set(id, { name: p.name, resolve: result => { returned?.(); resolve(result); } });
      s.activity?.();
      s.events!.push({ type: "tool-call", id, name: p.name, input: p.arguments });
    });
  }

  async shutdown() {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = undefined;
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = "";
  }
}
