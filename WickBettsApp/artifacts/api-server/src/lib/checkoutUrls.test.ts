import { test } from "node:test";
import assert from "node:assert/strict";
import { checkoutReturnUrls, portalReturnUrl } from "./checkoutUrls.js";

test("Auto Trader checkout returns to the Auto Trader page", () => {
  const u = checkoutReturnUrls("https://wickbetts.com/", "autotrader");
  assert.equal(u.success, "https://wickbetts.com/autotrader?checkout=success");
  assert.equal(u.cancel, "https://wickbetts.com/autotrader?checkout=cancelled");
});

test("from the app the return page is told to hand back to the app", () => {
  const u = checkoutReturnUrls("https://wickbetts.com", "autotrader", true);
  assert.equal(u.success, "https://wickbetts.com/autotrader?checkout=success&app=1");
});

test("other plans keep returning to the home page", () => {
  const u = checkoutReturnUrls("https://wickbetts.com", "membership", true);
  assert.equal(u.success, "https://wickbetts.com/?checkout=success");
});

test("billing portal only returns to known pages", () => {
  assert.equal(portalReturnUrl("https://wickbetts.com", "/autotrader"), "https://wickbetts.com/autotrader");
  assert.equal(portalReturnUrl("https://wickbetts.com", "/autotrader", true), "https://wickbetts.com/autotrader?app=1");
  assert.equal(portalReturnUrl("https://wickbetts.com", "https://evil.example"), "https://wickbetts.com/app/profile");
  assert.equal(portalReturnUrl("https://wickbetts.com", undefined), "https://wickbetts.com/app/profile");
});
