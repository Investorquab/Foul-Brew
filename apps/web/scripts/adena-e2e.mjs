// Plays one house game in headless Chromium as an Adena user. A stand-in for the Adena extension
// is injected into the page; it signs whatever the page asks for with a test key from Node, so the
// page's real Adena path runs: one approval at the table (session + sit), then session-signed moves.
// usage: node scripts/adena-e2e.mjs <app-url> <players.json> <index> <shots-dir> <out.json>
import fs from "node:fs";
import { createRequire } from "node:module";
import { MsgCall, MsgCreateSession } from "@gnolang/gno-js-client";
import { Sender, connect } from "../../relayer/src/chain.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");

const [url, keys, index, shots, out] = process.argv.slice(2);
const RPC = process.env.RPC_URL || "https://rpc.onyx.testnets.gno.land";
fs.mkdirSync(shots, { recursive: true });
const say = (s) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const rec = { errors: [], approvals: [], steps: [] };

const provider = await connect(RPC);
const players = JSON.parse(fs.readFileSync(keys, "utf8"));
const me = await Sender.fromMnemonic(provider, players[Number(index)].mnemonic);
const addr = await me.address();
say(`player ${addr}`);

// Adena's JSON messages, encoded the way the extension would.
const encode = (m) => {
  const v = m.value;
  if (m.type === "/vm.m_call") return { type_url: m.type, value: MsgCall.encode({ ...v, max_deposit: "" }).finish() };
  if (m.type === "/auth.m_create_session") {
    return {
      type_url: m.type,
      value: MsgCreateSession.encode({
        creator: v.creator,
        session_key: { type_url: v.session_key.type_url, value: Buffer.from(v.session_key.value, "base64") },
        expires_at: BigInt(v.expires_at),
        allow_paths: v.allow_paths,
        spend_limit: v.spend_limit,
        spend_period: BigInt(v.spend_period),
      }).finish(),
    };
  }
  throw new Error(`unsupported message ${m.type}`);
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on("console", (m) => { if (m.type() === "error") rec.errors.push(m.text()); });
page.on("pageerror", (e) => rec.errors.push(String(e)));
await page.exposeFunction("__adena", async (method, params) => {
  if (method === "GetAccount") {
    const bal = await provider.getBalance(addr, "ugnot").catch(() => 0);
    return { status: "success", data: { address: addr, coins: `${bal}ugnot`, chainId: "onyx-1" } };
  }
  if (method === "DoContract") {
    const types = params.messages.map((m) => m.type);
    const funcs = params.messages.map((m) => m.value.func).filter(Boolean);
    say(`approval: ${types.join(" + ")} ${funcs.join(",")}`);
    rec.approvals.push({ types, funcs });
    try {
      const r = await me.raw(params.messages.map(encode), funcs.join(",") || types[0], { gas: params.gasWanted, tries: 6 });
      return { status: "success", data: { hash: r.hash, height: r.height } };
    } catch (e) {
      return { status: "failure", message: String(e.message || e).slice(0, 300) };
    }
  }
  return { status: "success", data: {} };
});
await page.addInitScript(() => {
  const call = (m) => (p) => window.__adena(m, p);
  window.adena = {
    AddEstablish: async () => ({ status: "success" }),
    GetNetwork: async () => ({ status: "success", data: { chainId: "onyx-1" } }),
    SwitchNetwork: async () => ({ status: "success" }),
    GetAccount: call("GetAccount"),
    DoContract: call("DoContract"),
  };
});
const shot = (n) => page.screenshot({ path: `${shots}/${n}.png` });

await page.goto(url);
await page.waitForSelector("#play-adena");
await page.waitForTimeout(2000);
await page.click("#play-adena");
await page.waitForURL(/#\/t\/\d+/, { timeout: 180000 });
rec.table = Number(/#\/t\/(\d+)/.exec(page.url())[1]);
say(`table ${rec.table}`);

const seen = new Set();
let clickedSit = false; // once only: a failed sit costs a fee
const started = Date.now();
for (;;) {
  await page.waitForTimeout(2000);
  const phase = await page.textContent(".phase").catch(() => "");
  const act = await page.textContent("#act").catch(() => "");
  const key = `${phase}|${act.slice(0, 40)}`;
  if (!seen.has(key)) { seen.add(key); say(`${phase}: ${act.replace(/\s+/g, " ").slice(0, 110)}`); rec.steps.push({ at: Date.now() - started, phase, act: act.slice(0, 200) }); }
  if (/You won|You lost|Cancelled|The .* won/.test(act)) break;
  if (!seen.has(`shot-${phase}`) && phase) { seen.add(`shot-${phase}`); await shot(`${String(seen.size).padStart(2, "0")}-${phase.replace(/\W+/g, "-")}`); }
  if (!clickedSit && await page.$("#sit:not([disabled])")) { clickedSit = true; await page.click("#sit"); }
  else if (await page.$("#sleep:not([disabled])")) await page.click("#sleep");
  else if (await page.$("[data-t]") && await page.$("#night-go")) {
    const ts = await page.$$("[data-t]");
    await ts[Math.floor(Math.random() * ts.length)].click().catch(() => {});
    await page.click("#night-go", { timeout: 5000 }).catch(() => say("night click missed; retrying"));
  } else if (await page.$("[data-v]:not([disabled])") && !/Your vote:/.test(act)) {
    const vs = await page.$$("[data-v]");
    await vs[Math.floor(Math.random() * (vs.length - 1))].click().catch(() => {});
  }
  if (await page.$("#close:not([disabled])")) await page.click("#close");
  if (Date.now() - started > 40 * 60 * 1000) { say("giving up after 40 minutes"); break; }
}
await page.waitForTimeout(1500);
await shot("99-end");
rec.activity = await page.$$eval("#me li", (xs) => xs.map((x) => x.textContent));
rec.result = await page.textContent("#act");
rec.sessionsLeft = (await provider.getSessions(addr)).length;
fs.writeFileSync(out, JSON.stringify(rec, null, 2));
say(`done: ${rec.result.replace(/\s+/g, " ").slice(0, 120)}; approvals ${rec.approvals.length}; console errors ${rec.errors.length}`);
await browser.close();
