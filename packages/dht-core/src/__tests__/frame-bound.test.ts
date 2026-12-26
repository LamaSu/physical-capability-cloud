import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import { CoreTransport } from "../transport.js";

let wss: WebSocketServer | null = null;
afterEach(async () => { await new Promise<void>((r) => (wss ? wss.close(() => r()) : r())); wss = null; });

describe("frame bound", () => {
  it("closes an adopted peer that sends a frame above the bound, with 1009", async () => {
    const t = new CoreTransport({ maxFrameBytes: 1024 });
    const got: unknown[] = [];
    t.onMessage((_p, m) => got.push(m));
    // A server with ws's own (large) default payload limit: the transport's bound still holds.
    wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    wss.on("connection", (ws) => t.adoptSocket(ws));
    await new Promise((r) => wss!.on("listening", r));
    const port = (wss.address() as { port: number }).port;
    const client = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((r) => client.on("open", r));
    client.send(JSON.stringify({ protocol: "TEST", payload: "x" }));
    client.send(JSON.stringify({ protocol: "TEST", payload: "x".repeat(2048) }));
    const code = await new Promise<number>((r) => client.on("close", (c) => r(c)));
    expect(code).toBe(1009);
    expect(got).toHaveLength(1);
    await t.close();
  });
});
