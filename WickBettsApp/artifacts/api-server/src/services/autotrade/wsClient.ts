// Minimal RFC 6455 WebSocket client over node:https, for the TradeLocker
// stream. Unlike the built-in WebSocket it (1) always sends custom headers
// such as developer-api-key, on every Node version, and (2) reports the
// HTTP status and body when the server refuses the upgrade, instead of a
// bare close code 1006. Text frames, ping/pong and close only; no extensions.

import https from "node:https";
import http from "node:http";
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";

export interface MiniWs {
  readyState: number; // 0 connecting, 1 open, 3 closed
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (len < 126) head[1] = 0x80 | len;
  else if (len < 65536) {
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

/** Parses complete server frames from buf; returns frames and the unconsumed rest. */
export function decodeFrames(buf: Buffer): { frames: { fin: boolean; opcode: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { fin: boolean; opcode: number; payload: Buffer }[] = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const b0 = buf[off];
    const b1 = buf[off + 1];
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    const masked = (b1 & 0x80) !== 0;
    let mask: Buffer | null = null;
    if (masked) {
      if (buf.length - p < 4) break;
      mask = buf.subarray(p, p + 4);
      p += 4;
    }
    if (buf.length - p < len) break;
    let payload = buf.subarray(p, p + len);
    if (mask) {
      const out = Buffer.alloc(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
      payload = out;
    }
    frames.push({ fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, payload: Buffer.from(payload) });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

export function openWs(url: string, headers: Record<string, string>): MiniWs {
  const u = new URL(url);
  const secure = u.protocol === "wss:" || u.protocol === "https:";
  const ws: MiniWs = { readyState: 0, send: () => undefined, close: () => undefined, onopen: null, onmessage: null, onclose: null, onerror: null };
  let sock: Duplex | null = null;
  let closed = false;
  const finish = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    ws.readyState = 3;
    try {
      sock?.destroy();
    } catch {
      /* ignore */
    }
    ws.onclose?.({ code, reason });
  };

  const req = (secure ? https : http).request({
    host: u.hostname,
    port: u.port || (secure ? 443 : 80),
    path: `${u.pathname}${u.search}`,
    method: "GET",
    headers: {
      ...headers,
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
    },
    timeout: 20_000,
  });
  req.on("timeout", () => req.destroy(new Error("handshake timed out")));
  req.on("error", (err) => finish(1006, err.message));
  req.on("response", (res) => {
    // The server answered with a normal HTTP response: the upgrade was refused.
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c) => {
      if (body.length < 400) body += c;
    });
    res.on("end", () => finish(1006, `HTTP ${res.statusCode}${body ? `: ${body.replace(/\s+/g, " ").slice(0, 200)}` : ""}`));
  });
  req.on("upgrade", (_res, socket, head) => {
    sock = socket;
    ws.readyState = 1;
    let buf: Buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let partial: Buffer[] = [];
    ws.send = (data: string) => {
      if (ws.readyState === 1) socket.write(encodeFrame(0x1, Buffer.from(data, "utf8")));
    };
    ws.close = () => {
      if (ws.readyState === 1) {
        try {
          socket.write(encodeFrame(0x8, Buffer.alloc(0)));
        } catch {
          /* ignore */
        }
      }
      finish(1000, "closed by client");
    };
    const onData = (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const { frames, rest } = decodeFrames(buf);
      buf = Buffer.from(rest);
      for (const f of frames) {
        if (f.opcode === 0x9) socket.write(encodeFrame(0xa, f.payload));
        else if (f.opcode === 0x8) {
          const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005;
          finish(code, f.payload.subarray(2).toString("utf8"));
          return;
        } else if (f.opcode === 0x1 || f.opcode === 0x2 || f.opcode === 0x0) {
          partial.push(f.payload);
          if (f.fin) {
            const text = Buffer.concat(partial).toString("utf8");
            partial = [];
            ws.onmessage?.({ data: text });
          }
        }
      }
    };
    socket.on("data", onData);
    socket.on("close", () => finish(1006, "connection lost"));
    socket.on("error", (err) => finish(1006, err.message));
    ws.onopen?.({});
    if (buf.length) onData(Buffer.alloc(0));
  });
  req.end();
  return ws;
}
