import { test } from "node:test";
import assert from "node:assert/strict";
import * as fb from "../lib/foulbrew.mjs";

// Pinned against gno/p/foulbrew/hiddenrole (TestDealMatchesTheJSLibrary uses the same vectors).
test("deal: same seed and roles as the Gno package", () => {
  const seed = fb.dealSeed(7n, [fb.fromHex("01"), fb.fromHex("0202")], [1n, 2n, 3n]);
  assert.equal(fb.toHex(seed).length, 64);
  assert.equal(fb.toHex(seed), "695dd32591b06a3253cb7b206730181f05cdcb30b7221158cb16fbd3572162ac");
  assert.equal(fb.deal(8, seed).join(""), "01000012");
  assert.equal(fb.deal(5, seed).join(""), "10200");
});

test("deal: exact counts", () => {
  for (let n = 5; n <= 8; n++) {
    const [sp, hb] = fb.counts(n);
    for (let s = 0; s < 50; s++) {
      const r = fb.deal(n, fb.fromHex(s.toString(16).padStart(4, "0")));
      assert.equal(r.filter((x) => x === 1).length, sp);
      assert.equal(r.filter((x) => x === 2).length, hb);
    }
  }
});
