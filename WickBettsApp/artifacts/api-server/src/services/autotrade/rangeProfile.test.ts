import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetRangeProfiles, rangeProfileLevels, registerProfileBars, withProfileSymbol } from "./rangeProfile.js";
import { keyLevels } from "./candles.js";

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 1);

test("month and week volume profiles: POC where the volume traded, no look-ahead, keyLevels picks them up", () => {
  _resetRangeProfiles();
  // 40 days of hourly bars: price 100–110, heavy volume around 104.
  const bars = Array.from({ length: 40 * 24 }, (_, i) => {
    const mid = 105 + 5 * Math.sin(i / 17);
    const heavy = Math.abs(mid - 104) < 0.6;
    return { t: T0 + i * H, o: mid - 0.2, h: mid + 0.3, l: mid - 0.3, c: mid + 0.2, v: heavy ? 5000 : 100 };
  });
  registerProfileBars("NAS100", bars);
  const at = T0 + 35 * 24 * H;
  const lv = rangeProfileLevels(at, "NAS100");
  const poc = lv.find((l) => l.label === "1M POC");
  assert.ok(poc, "month POC");
  assert.ok(Math.abs(poc!.price - 104) < 0.6, `POC ${poc!.price}`);
  assert.ok(lv.some((l) => l.label === "1W POC"));
  assert.ok(lv.some((l) => l.label === "1M VAH") && lv.some((l) => l.label === "1M VAL"));
  // No look-ahead: a huge-volume block after `at` doesn't move the levels at `at`.
  registerProfileBars("NAS100", [{ t: at + H, o: 120, h: 121, l: 119, c: 120, v: 1e9 }]);
  assert.deepEqual(rangeProfileLevels(at, "NAS100"), lv);
  // Unknown market or no market set: nothing.
  assert.deepEqual(rangeProfileLevels(at, "EURUSD"), []);
  // keyLevels includes them while the market is set.
  const five = Array.from({ length: 60 }, (_, i) => ({ t: at - (60 - i) * 300_000, o: 105, h: 105.5, l: 104.5, c: 105, v: 10 }));
  const withSym = withProfileSymbol("NAS100", () => keyLevels(five, 1));
  assert.ok(withSym.some((l) => l.label === "1M POC"));
  assert.ok(!keyLevels(five, 1).some((l) => l.label === "1M POC"));
});
