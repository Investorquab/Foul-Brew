import test from "node:test";
import assert from "node:assert/strict";
import { makeSponsorBook } from "../src/sponsor.mjs";

const H = 3600 * 1000;
const t0 = Date.parse("2026-12-12T10:00:00Z");

test("a returning no-wallet player can be topped up after the cooling-off period", () => {
  const b = makeSponsorBook();
  b.take("g1a", "1.1.1.1", t0);
  assert.throws(() => b.take("g1a", "1.1.1.1", t0 + H), /funded recently/);
  b.take("g1a", "1.1.1.1", t0 + 7 * H);
});

test("eight friends behind one router can all be funded", () => {
  const b = makeSponsorBook();
  for (let i = 0; i < 8; i++) b.take(`g1f${i}`, "2.2.2.2", t0);
});

test("one network address cannot empty the sponsor", () => {
  const b = makeSponsorBook();
  for (let i = 0; i < 12; i++) b.take(`g1x${i}`, "3.3.3.3", t0);
  assert.throws(() => b.take("g1x99", "3.3.3.3", t0), /too many/);
  b.take("g1y", "4.4.4.4", t0);
});

test("the house stops at its daily cap", () => {
  const b = makeSponsorBook({}, { perAddrMs: H, perDay: 2, perIpDay: 99 });
  b.take("g1a", "1", t0); b.take("g1b", "2", t0);
  assert.throws(() => b.take("g1c", "3", t0), /used up/);
});

test("a refused request records nothing", () => {
  const b = makeSponsorBook({}, { perAddrMs: H, perDay: 1, perIpDay: 99 });
  b.take("g1a", "1", t0);
  assert.throws(() => b.take("g1b", "1", t0));
  assert.equal(b.state.addrs.g1b, undefined);
});
