// Plays one no-wallet house game in a real browser (headless Chromium), clicking the UI.
// usage: node scripts/browser-e2e.mjs <app-url> <shots-dir> <out.json>
import fs from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const [url, shots, out] = process.argv.slice(2);
fs.mkdirSync(shots, { recursive: true });
const say = (s) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const rec = { errors: [], proofs: [], steps: [] };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on("console", (m) => { if (m.type() === "error") rec.errors.push(m.text()); });
page.on("pageerror", (e) => rec.errors.push(String(e)));
const shot = (n) => page.screenshot({ path: `${shots}/${n}.png` });

await page.goto(url);
await page.waitForSelector("#play-burner");
await page.waitForTimeout(2500);
await shot("01-landing");
await page.click("#play-burner");
await page.waitForURL(/#\/t\/\d+/, { timeout: 180000 });
rec.table = Number(/#\/t\/(\d+)/.exec(page.url())[1]);
say(`table ${rec.table}`);

const seen = new Set();
const started = Date.now();
for (;;) {
  await page.waitForTimeout(2000);
  const phase = await page.textContent(".phase").catch(() => "");
  const act = await page.textContent("#act").catch(() => "");
  const key = `${phase}|${act.slice(0, 40)}`;
  if (!seen.has(key)) { seen.add(key); say(`${phase}: ${act.replace(/\s+/g, " ").slice(0, 110)}`); rec.steps.push({ at: Date.now() - started, phase, act: act.slice(0, 200) }); }
  if (/You won|You lost|Cancelled|The .* won/.test(act)) break;
  if (!seen.has(`shot-${phase}`) && phase) { seen.add(`shot-${phase}`); await shot(`02-${seen.size}-${phase.replace(/\W+/g, "-")}`); }
  if (await page.$("#sleep:not([disabled])")) await page.click("#sleep");
  else if (await page.$("[data-t]") && await page.$("#night-go")) {
    const ts = await page.$$("[data-t]");
    await ts[Math.floor(Math.random() * ts.length)].click();
    await page.click("#night-go");
  } else if (await page.$("[data-v]:not([disabled])") && !/Your vote:/.test(act)) {
    const vs = await page.$$("[data-v]");
    await vs[Math.floor(Math.random() * (vs.length - 1))].click();
  }
  if (await page.$("#close:not([disabled])")) await page.click("#close");
  if (Date.now() - started > 40 * 60 * 1000) { say("giving up after 40 minutes"); break; }
}
await page.waitForTimeout(1500);
await shot("03-end");
const activity = await page.$$eval("#me li", (xs) => xs.map((x) => x.textContent));
rec.activity = activity;
rec.proofs = activity.map((t) => /Proof ready in (\d+) ms/.exec(t)?.[1]).filter(Boolean).map(Number);
rec.result = await page.textContent("#act");
fs.writeFileSync(out, JSON.stringify(rec, null, 2));
say(`done: ${rec.result.replace(/\s+/g, " ").slice(0, 120)}; console errors ${rec.errors.length}`);
await browser.close();
