import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { GNOMES, lastNight, chooseSuspect, openingLine, voteLine } from "../src/talk.mjs";

test("the bots use the web app's seat names", () => {
  const web = fs.readFileSync(new URL("../../web/src/main.js", import.meta.url), "utf8");
  assert.ok(web.includes(`const GNOMES = ${JSON.stringify(GNOMES).replace(/,/g, ", ")};`));
});

test("last night is read from the newest dawn line", () => {
  assert.deepEqual(lastNight(["#4 dawn: mug 2 was spiked", "#9 night 2 falls", "#12 dawn: mug 3 was spiked, but the Herbalist saved it", "#13 day 2"]), { spiked: null, saved: 3 });
  assert.deepEqual(lastNight(["#4 dawn: mug 2 was spiked", "#5 mug 2 was Gnome"]), { spiked: 2, saved: null });
  assert.deepEqual(lastNight(["#4 dawn: every mug is clean"]), { spiked: null, saved: null });
  assert.deepEqual(lastNight([]), { spiked: null, saved: null });
});

test("a bot never suspects itself or the seat the Herbalist just saved", () => {
  for (let k = 0; k < 200; k++) {
    const s = chooseSuspect({ me: 1, alive: [0, 1, 2, 3], night: { spiked: null, saved: 2 } });
    assert.ok(s === 0 || s === 3, `suspect ${s}`);
  }
  assert.equal(chooseSuspect({ me: 1, alive: [1, 2], night: { spiked: null, saved: 2 } }), 2); // no one else left
});

test("every line fits the realm's rule: one line, 1 to 140 bytes", () => {
  const rs = [() => 0, () => 0.5, () => 0.99];
  for (const r of rs) {
    for (const night of [{ spiked: 7, saved: null }, { spiked: null, saved: 6 }, { spiked: null, saved: null }]) {
      for (const round of [1, 2]) {
        const l = openingLine({ me: 6, suspect: 4, night, round }, r);
        assert.ok(Buffer.byteLength(l) <= 140 && l.length > 0 && !/[\r\n]/.test(l), l);
        assert.ok(l.includes("Goldtooth"), l);
      }
    }
    for (const v of [{ target: 4, suspect: 4, hitBack: false }, { target: 7, suspect: 4, hitBack: false }, { target: 7, suspect: 4, hitBack: true }]) {
      const l = voteLine(v, r);
      assert.ok(Buffer.byteLength(l) <= 140 && l.includes(GNOMES[v.target]), l);
    }
  }
});

test("a bot that was saved speaks for itself, not about itself", () => {
  for (const r of [() => 0, () => 0.99]) {
    const l = openingLine({ me: 2, suspect: 4, night: { spiked: null, saved: 2 }, round: 1 }, r);
    assert.ok(!l.includes("Bess") && l.includes("Goldtooth"), l);
  }
});
