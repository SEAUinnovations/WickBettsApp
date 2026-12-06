import { test } from "node:test";
import assert from "node:assert/strict";
import { extractJson } from "./anthropic.js";
test("extractJson handles plain, fenced and wrapped replies", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":{"b":2}}\n```'), { a: { b: 2 } });
  assert.deepEqual(extractJson('Here you go: {"a":1} hope that helps'), { a: 1 });
  assert.equal(extractJson("no json"), null);
  assert.equal(extractJson("{broken"), null);
});
