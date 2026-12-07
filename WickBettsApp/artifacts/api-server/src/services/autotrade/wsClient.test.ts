import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { decodeFrames, encodeFrame, openWs } from "./wsClient.js";

test("frames round-trip (client frames are masked)", () => {
  const f = encodeFrame(0x1, Buffer.from('42/streams-api,["x"]'));
  assert.equal(f[1] & 0x80, 0x80);
  const { frames, rest } = decodeFrames(f);
  assert.equal(frames[0].payload.toString(), '42/streams-api,["x"]');
  assert.equal(rest.length, 0);
  const big = encodeFrame(0x1, Buffer.alloc(70_000, 97));
  assert.equal(decodeFrames(big).frames[0].payload.length, 70_000);
  assert.equal(decodeFrames(big.subarray(0, 100)).frames.length, 0);
});

test("refused upgrade reports the HTTP status and body", async () => {
  const srv = http.createServer((req, res) => {
    assert.equal(req.headers["developer-api-key"], "k");
    res.writeHead(401, { "content-type": "application/json" });
    res.end('{"code":"unauthorized.invalidApiKey"}');
  });
  await new Promise<void>((r) => srv.listen(0, r));
  const port = (srv.address() as any).port;
  const ev: any = await new Promise((resolve) => {
    const ws = openWs(`ws://127.0.0.1:${port}/x`, { "developer-api-key": "k" });
    ws.onclose = resolve;
  });
  srv.close();
  assert.match(ev.reason, /HTTP 401: \{"code":"unauthorized.invalidApiKey"\}/);
});

test("talks to a real upgrade: text out, text in, ping answered", async () => {
  const srv = http.createServer();
  const got: string[] = [];
  srv.on("upgrade", (req, sock) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC11B65`).digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const text = Buffer.from("0{\"pingInterval\":1000}");
    sock.write(Buffer.concat([Buffer.from([0x81, text.length]), text, Buffer.from([0x89, 0])]));
    sock.on("data", (d: Buffer) => {
      for (const f of decodeFrames(d).frames) got.push(`${f.opcode}:${f.payload.toString()}`);
      if (got.some((g) => g.startsWith("1:"))) sock.end();
    });
  });
  await new Promise<void>((r) => srv.listen(0, r));
  const port = (srv.address() as any).port;
  const msgs: string[] = [];
  await new Promise<void>((resolve) => {
    const ws = openWs(`ws://127.0.0.1:${port}/s`, {});
    ws.onmessage = (e) => {
      msgs.push(String(e.data));
      ws.send("40/streams-api,");
    };
    ws.onclose = () => resolve();
  });
  srv.close();
  assert.deepEqual(msgs, ['0{"pingInterval":1000}']);
  assert.ok(got.includes("10:"), "pong sent");
  assert.ok(got.includes("1:40/streams-api,"));
});
