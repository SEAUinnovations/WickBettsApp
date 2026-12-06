import { test } from "node:test";
import assert from "node:assert/strict";
import { extractJson, imageFromDataUrl } from "./anthropic.js";
test("extractJson handles plain, fenced and wrapped replies", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":{"b":2}}\n```'), { a: { b: 2 } });
  assert.deepEqual(extractJson('Here you go: {"a":1} hope that helps'), { a: 1 });
  assert.equal(extractJson("no json"), null);
  assert.equal(extractJson("{broken"), null);
});

test("imageFromDataUrl validates type and size for Claude", () => {
  const ok = imageFromDataUrl("data:image/png;base64,iVBORw0KGgo=");
  assert.ok(typeof ok !== "string" && ok.mediaType === "image/png" && ok.data === "iVBORw0KGgo=");
  const jpg = imageFromDataUrl("data:image/jpg;base64,AAAA");
  assert.ok(typeof jpg !== "string" && jpg.mediaType === "image/jpeg");
  assert.equal(typeof imageFromDataUrl("data:image/bmp;base64,AAAA"), "string");
  assert.equal(typeof imageFromDataUrl("https://example.com/x.png"), "string");
  assert.match(imageFromDataUrl(`data:image/png;base64,${"A".repeat(7_100_000)}`) as string, /5 MB/);
});
