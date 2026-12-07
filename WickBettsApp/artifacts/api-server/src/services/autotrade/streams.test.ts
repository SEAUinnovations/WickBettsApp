import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TRADELOCKER_DEVELOPER_API_KEY = "dev-key-for-tests";

const { parseFrame, encodeEvent, encodeConnect, jwtClaims, bareAccountId, applyStreamMessage, streamsHub, setWsFactory } = await import("./streams.js");

const jwt = (claims: object) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

test("parses Engine.IO / Socket.IO frames", () => {
  assert.deepEqual(parseFrame('0{"sid":"a","pingInterval":1000,"pingTimeout":60000}'), { kind: "open", pingInterval: 1000, pingTimeout: 60000 });
  assert.deepEqual(parseFrame("2"), { kind: "ping" });
  assert.deepEqual(parseFrame('40/streams-api,{"sid":"x"}'), { kind: "nsConnect" });
  assert.deepEqual(parseFrame('42/streams-api,["connection",{"status":"ok","code":"connected"}]'), {
    kind: "event",
    name: "connection",
    args: [{ status: "ok", code: "connected" }],
    id: null,
  });
  assert.deepEqual(parseFrame('43/streams-api,7[{"status":"ok","code":"connected"}]'), { kind: "ack", id: 7, args: [{ status: "ok", code: "connected" }] });
  assert.equal(parseFrame('44/streams-api,{"message":"nope"}').kind, "nsError");
  assert.equal(parseFrame("garbage").kind, "other");
});

test("encodes connect and events with ack ids", () => {
  assert.equal(encodeConnect(), "40/streams-api,");
  assert.equal(encodeEvent("subscriptions", { action: "SUBSCRIBE", token: "t" }, 3), '42/streams-api,3["subscriptions",{"action":"SUBSCRIBE","token":"t"}]');
});

test("reads brand and account from the token, and strips the prefix", () => {
  assert.deepEqual(jwtClaims(jwt({ brand: "GENFX", aid: "D#2682389" })), { brand: "GENFX", aid: "D#2682389" });
  assert.equal(jwtClaims("not-a-jwt"), null);
  assert.equal(bareAccountId("D#2682389"), "2682389");
});

test("applies snapshot, updates and closes", () => {
  const a: any = { positions: new Map(), closed: new Map(), status: null, synced: false, subscribed: true, lastMessageAt: 0 };
  applyStreamMessage(a, { type: "AccountStatus", currency: "USD", balance: "10000", equity: "10012.5", positionPnLs: [{ positionId: "144115188076017329", pnl: "12.5" }] });
  applyStreamMessage(a, { type: "Position", positionId: "144115188076017329", instrument: "NAS100", side: "SELL", lots: "0.5", openPrice: "21000.5" });
  applyStreamMessage(a, { type: "Property", name: "SyncEnd" });
  applyStreamMessage(a, { type: "SomethingNew", foo: 1 });
  assert.equal(a.synced, true);
  assert.equal(a.status.equity, 10012.5);
  assert.equal(a.status.pnl.get("144115188076017329"), 12.5);
  // IDs stay strings (they exceed 2^53).
  assert.deepEqual(a.positions.get("144115188076017329"), { positionId: "144115188076017329", instrument: "NAS100", side: "sell", lots: 0.5, openPrice: 21000.5 });
  applyStreamMessage(a, { type: "ClosePosition", positionId: "144115188076017329", closePrice: "20990" });
  assert.equal(a.positions.size, 0);
  assert.equal(a.closed.get("144115188076017329").price, 20990);
  applyStreamMessage(a, { type: "Property", name: "Disconnected" });
  assert.equal(a.synced, false);
  assert.equal(a.subscribed, false);
});

test("hub: handshake, subscribe with ack, snapshot, lookup by bare id", async () => {
  const sent: string[] = [];
  let headers: any = null;
  let url = "";
  class FakeWs {
    readyState = 0;
    onopen: any = null;
    onmessage: any = null;
    onclose: any = null;
    onerror: any = null;
    constructor(u: string, h: any) {
      url = u;
      headers = h;
      queueMicrotask(() => {
        this.readyState = 1;
        this.push('0{"sid":"s","pingInterval":1000,"pingTimeout":60000}');
      });
    }
    push(f: string) {
      this.onmessage?.({ data: f });
    }
    send(f: string) {
      sent.push(f);
      if (f === "40/streams-api,") {
        this.push('40/streams-api,{"sid":"n"}');
        this.push('42/streams-api,["connection",{"status":"ok","code":"connected","message":""}]');
      }
      const m = /^42\/streams-api,(\d+)\["subscriptions",(.*)\]$/.exec(f);
      if (m) {
        const body = JSON.parse(m[2]);
        assert.equal(body.action, "SUBSCRIBE");
        const base = { brandId: "GENFX", accountId: "D#2682389", userId: "u" };
        this.push(`42/streams-api,["stream",${JSON.stringify({ ...base, type: "AccountStatus", currency: "USD", balance: "10000", equity: "9990", positionPnLs: [] })}]`);
        this.push(`42/streams-api,["stream",${JSON.stringify({ ...base, type: "Position", positionId: "9007199254740993", instrument: "US30", side: "BUY", lots: "1", openPrice: "44000" })}]`);
        this.push(`42/streams-api,["stream",${JSON.stringify({ ...base, type: "Property", name: "SyncEnd" })}]`);
        this.push(`43/streams-api,${m[1]}[{"status":"ok","code":"connected","message":"","remainingRequests":4999}]`);
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1000 });
    }
  }
  setWsFactory((u, h) => new FakeWs(u, h) as any);

  streamsHub.register("demo|GenFX|me@example.com", {
    fetchTokens: async () => [{ accessToken: jwt({ brand: "GENFX", aid: "D#2682389" }), expireDate: new Date(Date.now() + 3_600_000).toISOString() }],
  });
  for (let i = 0; i < 50 && !streamsHub.account("2682389"); i++) await new Promise((r) => setTimeout(r, 5));

  assert.match(url, /^wss:\/\/api\.tradelocker\.com\/streams-api\/socket\.io\/\?EIO=4&transport=websocket$/);
  assert.equal(headers["developer-api-key"], "dev-key-for-tests");
  const acct = streamsHub.account("2682389");
  assert.ok(acct, "account should be streaming");
  assert.equal(acct!.status!.equity, 9990);
  assert.equal(acct!.positions.get("9007199254740993")!.instrument, "US30");
  assert.equal(streamsHub.status().connected, true);
  assert.equal(streamsHub.account("999"), null);
});
