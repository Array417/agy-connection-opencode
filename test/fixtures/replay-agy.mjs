#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const frames = readFileSync(process.env.ACP_RECORDING, "utf8").trim().split("\n").map(line => JSON.parse(line));
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  while (frames[0]?.update) {
    send({ method: "session/update", params: { sessionId: params.sessionId, update: frames.shift().update } });
  }
  const frame = frames.shift();
  if (method !== frame?.method) throw new Error(`Unexpected RPC ${method}`);
  send({ id, result: frame.result });
}
