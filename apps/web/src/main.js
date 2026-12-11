import "./polyfills.js";
import { Seat, Relayer, PHASE, PHASE_NAMES, ROLE_NAMES, SKIP } from "./core.mjs";
import { burnerWallet, adenaWallet, hasAdena } from "./wallets.js";

const CONFIG = {
  relayer: import.meta.env.VITE_RELAYER_URL ?? "http://127.0.0.1:8787",
  rpc: import.meta.env.VITE_RPC_URL ?? "https://rpc.onyx.testnets.gno.land",
  realm: import.meta.env.VITE_REALM ?? "gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew",
  chainId: "onyx-1",
  gnoweb: "https://onyx.testnets.gno.land",
};
const BLOCK_SECONDS = 3;

const app = document.getElementById("app");
const relayer = new Relayer(CONFIG.relayer);
let wallet = null;
let health = null;
let view = null; // the running table view, stopped when the route changes

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => (a ? `${a.slice(0, 7)}…${a.slice(-4)}` : "");
const gnot = (u) => (u / 1e6).toFixed(2);

// ---- Proofs run in a worker ----
const worker = new Worker(new URL("./prover.worker.js", import.meta.url), { type: "module" });
const pending = new Map();
let nextJob = 0;
worker.onmessage = ({ data }) => {
  const p = pending.get(data.id);
  pending.delete(data.id);
  if (data.error) p.reject(new Error(data.error));
  else p.resolve(data);
};
const zkBase = new URL("zk/", document.baseURI).href;
const prover = (circuit, input) => new Promise((resolve, reject) => {
  const id = nextJob++;
  pending.set(id, { resolve, reject });
  worker.postMessage({ id, circuit, input, zkBase });
});

const store = { get: (k) => localStorage.getItem(k), set: (k, v) => localStorage.setItem(k, v) };

// ---- Wallet choice ----
async function useWallet(kind) {
  wallet = kind === "adena" ? await adenaWallet(CONFIG) : await burnerWallet(CONFIG);
  localStorage.setItem("foulbrew/v1/wallet", kind);
  const addr = await wallet.address();
  document.getElementById("who").textContent = `${wallet.label}: ${short(addr)}`;
  return wallet;
}

async function fundBurnerIfNeeded(say) {
  const bal = await wallet.balance().catch(() => 0);
  if (bal >= 800_000) return;
  say("Getting testnet GNOT for your seat from the house sponsor…");
  await relayer.sponsor(await wallet.address());
  for (let i = 0; i < 40; i++) {
    if ((await wallet.balance().catch(() => 0)) >= 500_000) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("The sponsor's GNOT has not arrived yet. Try again in a minute.");
}

// ---- Landing ----
async function landing() {
  app.innerHTML = `
    <section class="hero">
      <div>
        <h1>Someone at this table has spiked the ale.</h1>
        <p class="lead">A hidden-role game on Gno.land. Nobody deals the cards: the table deals itself from every player's seed.
        At night the poisoner, the herbalist and everyone else send proofs that look exactly alike, so the chain never learns who did what.</p>
        <p class="muted small">Five seats. About ten minutes. A refundable 0.5 testnet GNOT bond keeps everyone honest.</p>
      </div>
      <div class="panel">
        <h2>Play against the house</h2>
        <p class="muted">You and four house bots. The bots are ours and labelled; each one only knows its own card.</p>
        <div class="choices">
          <button class="primary" id="play-burner">Play with no wallet</button>
          <button id="play-adena">Play with Adena</button>
        </div>
        <p class="small muted" style="margin-top:10px">No wallet: this browser makes a throwaway key and the house sponsor funds the seat. Adena: your own wallet and testnet GNOT. You approve once, when you sit down; that approval also lets this tab sign your later moves for this game only, for four hours.</p>
        <p class="status" id="say"></p>
      </div>
    </section>
    <div class="grid2">
      <section class="panel">
        <h2>Tables</h2>
        <div id="tables"><p class="muted">Reading the chain…</p></div>
      </section>
      <section class="panel">
        <h2>What the chain sees</h2>
        <p class="sees">Who sits where, the bonds, and the public votes. That a valid night proof arrived from <b>some</b> living seat, never which one or what kind.
        Which role sits in which ticket slot, but not which seat holds which ticket, until that seat dies and opens it.</p>
        <p class="sees muted small">Every proof is checked on chain by the game's realm. The relayer only forwards proofs; it cannot read or change them.</p>
      </section>
    </div>`;
  const say = (t, err) => { const el = document.getElementById("say"); el.textContent = t; el.className = err ? "status err" : "status"; };
  const play = async (kind) => {
    try {
      say(kind === "adena" ? "Connecting Adena…" : "Making your throwaway key…");
      await useWallet(kind);
      if (kind === "burner") await fundBurnerIfNeeded(say);
      say("Finding a house table…");
      const { table } = await relayer.house();
      location.hash = `#/t/${table}?join=1`;
    } catch (e) {
      say(e.message, true);
    }
  };
  document.getElementById("play-burner").onclick = () => play("burner");
  const ad = document.getElementById("play-adena");
  ad.onclick = () => play("adena");
  if (!hasAdena()) ad.title = "Install the Adena extension to play with your own wallet";

  try {
    const { tables } = await relayer.tables();
    document.getElementById("tables").innerHTML = tables.length ? `
      <table class="tables"><thead><tr><th>Table</th><th>Seats</th><th>Phase</th><th></th></tr></thead><tbody>
      ${tables.map((t) => `<tr><td>#${t.id}${t.house ? ' <span class="muted small">house</span>' : ""}</td><td>${t.seated}/${t.size}</td>
        <td>${esc(PHASE_NAMES[t.phase])}${t.winner ? ` <span class="muted small">(${esc(t.winner)})</span>` : ""}</td>
        <td><a href="#/t/${t.id}">${t.phase === PHASE.OPEN ? "Look" : "Watch"}</a></td></tr>`).join("")}
      </tbody></table>` : `<p class="muted">No tables yet.</p>`;
  } catch (e) {
    document.getElementById("tables").innerHTML = `<p class="err">Could not read tables: ${esc(e.message)}</p>`;
  }
}

// ---- A table ----
const ROLE_TEXT = {
  0: ["Gnome", "Find the Spiker. At night you sleep; by day you vote."],
  1: ["Spiker", "Each night, spike one mug. Survive until the Spikers match the rest."],
  2: ["Herbalist", "Each night, guard one mug from poison. You may guard yourself."],
};

function tableView(id, join) {
  let seat = null;
  let state = null;
  let height = 0;
  let stopped = false;
  let chosen = null;
  let busy = false;
  const activity = [];

  app.innerHTML = `
    <p><a href="#/">Back to the tavern</a></p>
    <div class="board">
      <div><div class="felt" id="felt"></div></div>
      <div>
        <section class="panel" id="me"></section>
        <section class="panel" id="act"></section>
        <section class="panel"><h3>What the chain sees</h3><div id="sees" class="sees"></div></section>
        <section class="panel"><h3>Table log</h3><ol class="log" id="log" reversed></ol></section>
      </div>
    </div>`;

  const note = (kind, text) => {
    activity.unshift({ kind, text, at: new Date().toLocaleTimeString() });
    activity.length = Math.min(activity.length, 12);
    renderMe();
  };

  async function ensureSeat() {
    if (seat || !wallet) return seat;
    seat = new Seat({ table: id, signer: wallet, prover, relayer, store, onEvent: (k, t) => note(k, t) });
    await seat.me();
    return seat;
  }

  async function tick() {
    if (stopped) return;
    try {
      state = await relayer.table(id);
      height = state.height ?? height;
      if (seat) {
        seat.state = state;
        if (!busy) seat.auto().catch((e) => note("error", e.message));
      }
      render();
    } catch (e) {
      note("error", `Reading the table failed: ${e.message}. Retrying.`);
    }
    if (!stopped) setTimeout(tick, 2500);
  }

  const run = async (label, f) => {
    if (busy) return;
    busy = true;
    renderAct();
    try {
      await f();
    } catch (e) {
      note("error", `${label}: ${e.message}`);
    } finally {
      busy = false;
      renderAct();
    }
  };

  function render() {
    renderFelt();
    renderMe();
    renderAct();
    renderSees();
    document.getElementById("log").innerHTML = state.log.slice().reverse().map((l) => `<li>${esc(l.replace(/^#\d+ /, ""))}</li>`).join("");
  }

  function renderFelt() {
    const s = state;
    const n = s.size;
    const meIdx = seat ? seat.seatIndex() : -1;
    const left = Math.max(0, (s.deadline - height) * BLOCK_SECONDS);
    const clock = s.phase >= PHASE.OVER ? (s.winner ? `Result: ${esc(s.winner)}` : "") :
      height ? (left > 0 ? `about ${left > 90 ? Math.round(left / 60) + " min" : left + " s"} left` : "time is up") : "";
    let html = `<div class="center"><div class="muted small">Table ${s.id}${s.round ? ` · round ${s.round}` : ""}</div>
      <div class="phase">${esc(PHASE_NAMES[s.phase])}</div><div class="clock">${clock}</div></div>`;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 2 * Math.PI - Math.PI / 2;
      const x = 50 + 40 * Math.cos(a), y = 50 + 40 * Math.sin(a);
      const st = s.seats[i];
      if (!st) {
        html += `<div class="mug" style="left:${x}%;top:${y}%"><div class="cup" style="opacity:.35">${i}</div><span class="tag muted">empty</span></div>`;
        continue;
      }
      const bot = health?.bots?.includes(st.addr);
      const role = st.revealed ? ROLE_NAMES[s.roles[st.slot]] : "";
      const vote = s.phase === PHASE.DAY && st.vote >= 0 ? (st.vote === SKIP ? "skip" : `votes ${st.vote}`) : "";
      html += `<div class="mug ${i === meIdx ? "me" : ""} ${st.alive ? "" : "out"}" style="left:${x}%;top:${y}%">
        <div class="cup" aria-label="Mug ${i}">${i}</div>
        <div>${i === meIdx ? "<b>you</b>" : bot ? "house bot" : esc(short(st.addr))}</div>
        ${st.alive ? "" : `<span class="tag">out</span>`}
        ${role ? `<span class="tag role-${role.toLowerCase()}">${role}</span>` : ""}
        ${vote ? `<div class="vote">${vote}</div>` : ""}</div>`;
    }
    document.getElementById("felt").innerHTML = html;
  }

  function renderMe() {
    const el = document.getElementById("me");
    if (!el || !state) return;
    const r = seat?.role();
    const meIdx = seat ? seat.seatIndex() : -1;
    let card = "";
    if (meIdx >= 0 && r !== null && r !== undefined) {
      const [name, goal] = ROLE_TEXT[r];
      card = `<div class="card ${name.toLowerCase()}"><div class="small">Your card, known only to this browser</div><h3>${name}</h3><p>${goal}</p></div>`;
    } else if (meIdx >= 0) {
      card = `<p class="muted">You hold mug ${meIdx}. Your card arrives when every seed is in.</p>`;
    } else {
      card = `<p class="muted">You are watching this table.</p>`;
    }
    el.innerHTML = `${card}
      <ul class="log" style="margin-top:12px">${activity.map((a) => `<li class="${a.kind === "error" ? "err" : ""}">${esc(a.at)} ${esc(a.text)}</li>`).join("")}</ul>`;
  }

  function renderAct() {
    const el = document.getElementById("act");
    if (!el || !state) return;
    const s = state;
    const meIdx = seat ? seat.seatIndex() : -1;
    const alive = meIdx >= 0 && s.seats[meIdx].alive;
    const others = s.seats.map((_, k) => k).filter((k) => k !== meIdx && s.seats[k].alive);
    const expired = height && height > s.deadline && s.phase > PHASE.OPEN && s.phase < PHASE.OVER;
    let h = "";
    if (s.phase === PHASE.OPEN && meIdx < 0) {
      const full = s.seats.length >= s.size;
      h = `<h3>Take a seat</h3><p class="muted">Bond: 0.5 testnet GNOT, returned when the game ends if you play it out.</p>
        <div class="choices">${wallet ? `<button class="primary" id="sit" ${full || busy ? "disabled" : ""}>Sit down</button>` :
        `<button class="primary" id="w-burner">Play with no wallet</button><button id="w-adena">Play with Adena</button>`}</div>`;
    } else if (s.phase === PHASE.OPEN) {
      h = `<h3>Waiting for the table to fill</h3><p class="muted">${s.seats.length} of ${s.size} seats taken.</p>`;
    } else if (s.phase === PHASE.TICKETS || s.phase === PHASE.SEEDS) {
      h = `<h3>The deal</h3><p class="muted">${s.phase === PHASE.TICKETS
        ? `Anonymous tickets: ${s.tickets.length} of ${s.size}. Yours is made in this browser and sent through the relayer.`
        : `Seeds revealed: ${s.seats.filter((x) => x.seed).length} of ${s.size}. The roles are dealt from all of them together.`}</p>`;
    } else if (s.phase === PHASE.NIGHT && alive) {
      const r = seat.role();
      if (seat.nightDone()) {
        h = `<h3>Night ${s.round}</h3><p>Your proof is in. Waiting for the others: ${s.proofs} of ${s.seats.filter((x) => x.alive).length}.</p>`;
      } else if (r === 0) {
        h = `<h3>Night ${s.round}</h3><p class="muted">Gnomes sleep, but still send a proof so nobody can tell you apart from the Spiker.</p>
          <div class="choices"><button class="primary" id="sleep" ${busy ? "disabled" : ""}>Send my sleep proof</button></div>`;
      } else {
        const verb = r === 1 ? "Spike" : "Guard";
        const targets = r === 2 ? [meIdx, ...others] : others;
        h = `<h3>Night ${s.round}: ${r === 1 ? "whose ale do you spike?" : "whose mug do you guard?"}</h3>
          <div class="choices">${targets.map((k) => `<button data-t="${k}" class="${chosen === k ? "chosen" : ""}">${verb} mug ${k}${k === meIdx ? " (you)" : ""}</button>`).join("")}</div>
          <div class="choices"><button class="primary" id="night-go" ${chosen === null || busy ? "disabled" : ""}>Send</button></div>`;
      }
    } else if (s.phase === PHASE.DAY && alive) {
      const mine = s.seats[meIdx].vote;
      h = `<h3>Day ${s.round}: who goes out?</h3><p class="muted">The mug with the most votes goes out. A tie or a skip sends nobody out.${mine >= 0 ? ` Your vote: ${mine === SKIP ? "skip" : "mug " + mine}. You can change it.` : ""}</p>
        <div class="choices">${others.map((k) => `<button data-v="${k}" ${busy ? "disabled" : ""}>Mug ${k}</button>`).join("")}<button data-v="${SKIP}" ${busy ? "disabled" : ""}>Skip</button></div>`;
    } else if (s.phase === PHASE.REVEAL || s.phase === PHASE.END) {
      h = `<h3>${s.phase === PHASE.REVEAL ? `Mug ${s.pending} opens their ticket` : "Everyone opens their ticket"}</h3><p class="muted">A reveal proof shows which ticket slot a seat held, so its role becomes public.</p>`;
    } else if (s.phase >= PHASE.OVER) {
      const won = seat && meIdx >= 0 && seat.role() !== null && ((s.winner === "spikers") === (seat.role() === 1));
      h = `<h3>${s.phase === PHASE.OVER ? (meIdx >= 0 ? (won ? "You won" : "You lost") : `The ${esc(s.winner)} won`) : "Cancelled"}</h3>
        <p class="muted">${s.phase === PHASE.OVER ? `The ${s.winner === "spikers" ? "Spikers" : "Gnomes"} won. ` : `${esc(s.winner)}. `}The realm has paid out the bonds.</p>
        <div class="choices"><a class="btn" href="#/">Back to the tavern</a></div>`;
    } else {
      h = `<h3>${esc(PHASE_NAMES[s.phase])}</h3><p class="muted">${meIdx >= 0 ? "You are out of the game. You can keep watching." : "Watching."}</p>`;
    }
    if (expired) h += `<div class="choices"><button id="close" ${busy || !wallet ? "disabled" : ""}>Move the table on</button></div><p class="small muted">The phase has run out of time. Anyone can close it.</p>`;
    if (seat && meIdx >= 0) h += `<p class="small" style="margin-top:12px"><a href="#" id="export">Back up this table's secrets</a></p>`;
    el.innerHTML = h;

    const on = (sel, f) => el.querySelectorAll(sel).forEach((b) => (b.onclick = f));
    on("#w-burner", () => run("Joining", async () => { await useWallet("burner"); await fundBurnerIfNeeded((t) => note("info", t)); await ensureSeat(); renderAct(); }));
    on("#w-adena", () => run("Joining", async () => { await useWallet("adena"); await ensureSeat(); renderAct(); }));
    on("#sit", () => run("Taking a seat", async () => { await ensureSeat(); await seat.sit(); }));
    on("#sleep", () => run("Night", () => seat.night(null)));
    on("[data-t]", (e) => { chosen = Number(e.currentTarget.dataset.t); renderAct(); });
    on("#night-go", () => run("Night", async () => { await seat.night(chosen); chosen = null; }));
    on("[data-v]", (e) => { const v = Number(e.currentTarget.dataset.v); run("Vote", () => seat.vote(v)); });
    on("#close", () => run("Closing the phase", () => seat.closePhase()));
    on("#export", (e) => {
      e.preventDefault();
      const blob = new Blob([seat.exportSecrets()], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `foulbrew-table-${id}-secrets.json`;
      a.click();
    });
  }

  function renderSees() {
    const s = state;
    const relayerAddr = health?.relayer ? short(health.relayer) : "the relayer";
    let t = `<p>Seats and bonds: <b>${s.seats.length}</b>. Tickets in: <b>${s.tickets.length}</b>, every one sent by ${esc(relayerAddr)}.</p>`;
    if (s.roles.length) t += `<p>Roles by ticket slot (public): ${s.roles.map((r, k) => `${k}: ${ROLE_NAMES[r]}`).join(", ")}. Which seat holds which slot: hidden.</p>`;
    if (s.phase === PHASE.NIGHT) t += `<p>Tonight: <b>${s.proofs}</b> of ${s.seats.filter((x) => x.alive).length} night proofs. Each is valid and from a living seat; the chain cannot tell a poison from a sleep.</p>`;
    t += `<p class="small"><a href="${CONFIG.gnoweb}/r/${CONFIG.realm.split("gno.land/r/")[1]}:t/${s.id}" target="_blank" rel="noopener">See this table on gnoweb</a></p>`;
    document.getElementById("sees").innerHTML = t;
  }

  (async () => {
    const kind = localStorage.getItem("foulbrew/v1/wallet");
    if (!wallet && kind === "burner") await useWallet("burner").catch(() => {});
    if (wallet) await ensureSeat();
    if (join && seat) {
      const s = await relayer.table(id);
      seat.state = s;
      if (s.phase === PHASE.OPEN && seat.seatIndex() < 0) await run("Taking a seat", () => seat.sit());
    }
    tick();
  })();
  return { stop: () => (stopped = true) };
}

// ---- Routing ----
async function route() {
  view?.stop();
  view = null;
  const m = /^#\/t\/(\d+)(\?join=1)?/.exec(location.hash);
  if (m) view = tableView(Number(m[1]), Boolean(m[2]));
  else await landing();
}
window.addEventListener("hashchange", route);
relayer.health().then((h) => (health = h)).catch(() => {});
route();
