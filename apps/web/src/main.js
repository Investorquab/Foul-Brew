import "./polyfills.js";
import { Seat, Relayer, PHASE, PHASE_NAMES, ROLE_NAMES, SKIP, BOND } from "./core.mjs";
import { verifyDeal } from "./verify.mjs";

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

// ---- Proofs run in a worker, started on the first proof ----
let worker = null;
const pending = new Map();
let nextJob = 0;
const zkBase = new URL("zk/", document.baseURI).href;
const prover = (circuit, input) => new Promise((resolve, reject) => {
  if (!worker) {
    worker = new Worker(new URL("./prover.worker.js", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) p.reject(new Error(data.error));
      else p.resolve(data);
    };
  }
  const id = nextJob++;
  pending.set(id, { resolve, reject });
  worker.postMessage({ id, circuit, input, zkBase });
});

// Wallet code (gno-js-client and friends) loads only when someone picks a wallet.
const hasAdena = () => typeof window !== "undefined" && Boolean(window.adena);

const store = { get: (k) => localStorage.getItem(k), set: (k, v) => localStorage.setItem(k, v) };

// ---- Wallet choice ----
async function useWallet(kind) {
  const { burnerWallet, adenaWallet } = await import("./wallets.js");
  wallet = kind === "adena" ? await adenaWallet(CONFIG) : await burnerWallet(CONFIG);
  localStorage.setItem("foulbrew/v1/wallet", kind);
  const addr = await wallet.address();
  document.getElementById("who").textContent = `${wallet.label}: ${short(addr)}`;
  return wallet;
}

// The newest unfinished table this address sits at, if any.
async function myOpenTable(addr) {
  const { tables } = await relayer.tables();
  const t = tables.find((x) => x.phase < PHASE.OVER && x.players?.includes(addr));
  return t ? t.id : null;
}

// Enough for the bond, the seat's storage deposit and the game's fees, in ugnot.
const SEAT_NEEDS = BOND + 300_000;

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

// A chain or wallet error, cut down to the sentence a player needs.
function friendly(e) {
  const t = String(e?.message ?? e);
  const panic = /VM panic: ([^\n]+)/.exec(t) ?? /format:"([^"]+)"/.exec(t);
  const msg = panic ? panic[1].trim() : t.split("\n")[0].replace(/^Error: /, "");
  const known = {
    "the phase is still running": "Not yet: the chain says this phase still has time left.",
  };
  if (known[msg]) return known[msg];
  if (/insufficient funds|insufficient coins/i.test(t)) return "This wallet does not have enough testnet GNOT for that move.";
  return msg.length > 160 ? msg.slice(0, 157) + "…" : msg;
}

// ---- Rules, in plain words ----
const RULES_HTML = `
  <ol class="steps">
    <li><b>Five players, five secret cards.</b> Three Gnomes, one Herbalist, one Spiker. You see only your own card.</li>
    <li><b>Night.</b> The Spiker picks one mug to spike. The Herbalist picks one mug to guard. Gnomes sleep.
      If the Spiker picks a guarded mug, nothing happens; otherwise that player is out.</li>
    <li><b>Day.</b> Everyone left votes on who to throw out. Most votes goes out. A tie or a skip throws out nobody.
      Whoever goes out shows their card.</li>
    <li><b>Who wins.</b> Gnomes and the Herbalist win when the Spiker is out.
      The Spiker wins on reaching the last two.</li>
  </ol>
  <p class="small muted">Night and day repeat until one side wins. Your bond comes back at the end.</p>`;

// The realm's log lines, said plainly.
function plain(line) {
  const l = line.replace(/^#\d+ /, "");
  const rules = [
    [/^dawn: mug (\d+) was spiked$/, (m) => `Morning: mug ${m[1]} was spiked in the night and is out.`],
    [/^dawn: a spiked mug was saved by the Herbalist$/, () => "Morning: the Spiker struck, but the Herbalist saved that mug."],
    [/^dawn: every mug is clean$/, () => "Morning: nobody was spiked."],
    [/^the table threw out mug (\d+)$/, (m) => `The table voted mug ${m[1]} out.`],
    [/^no one was thrown out$/, () => "Tie or skip: nobody was thrown out."],
    [/^mug (\d+) was (.+)$/, (m) => `Mug ${m[1]} turns over their card: ${m[2]}.`],
    [/^the (gnomes|spikers) win; everyone reveals$/, (m) => `The ${m[1] === "gnomes" ? "Gnomes" : "Spiker"} won. Everyone shows their card.`],
    [/^night (\d+) falls$/, (m) => `Night ${m[1]} falls.`],
    [/^day (\d+)$/, (m) => `Day ${m[1]}: time to vote.`],
    [/^roles dealt$/, () => "The cards are dealt."],
    [/^table full; tickets open$/, () => "The table is full. Shuffling the cards."],
    [/^all tickets in; seats reveal their seeds$/, () => "Cards shuffled. Dealing."],
  ];
  for (const [re, f] of rules) {
    const m = re.exec(l);
    if (m) return f(m);
  }
  return l.charAt(0).toUpperCase() + l.slice(1);
}

// What is happening now, and what (if anything) you do.
function nowText(s, alive) {
  switch (s.phase) {
    case PHASE.OPEN: return "Waiting for players. The game starts when all five seats are taken.";
    case PHASE.TICKETS:
    case PHASE.SEEDS: return "Shuffling and dealing the cards. Nothing for you to do; this takes about a minute.";
    case PHASE.NIGHT: return alive ? "Night: everyone acts in secret. Use your card below." : "Night: the players left act in secret.";
    case PHASE.DAY: return alive ? "Day: vote below for the mug you think is the Spiker." : "Day: the players left are voting.";
    case PHASE.REVEAL: return "Someone is out. Their card is being turned over.";
    case PHASE.END: return "The game is decided. Every card is being turned over.";
    case PHASE.OVER: return "Game over.";
    default: return "This table was cancelled.";
  }
}

const STEPS = ["Seats", "Deal", "Night", "Day", "Result"];
function stepOf(s) {
  if (s.phase === PHASE.OPEN) return 0;
  if (s.phase <= PHASE.SEEDS) return 1;
  if (s.phase === PHASE.NIGHT) return 2;
  if (s.phase === PHASE.DAY) return 3;
  if (s.phase === PHASE.REVEAL) return /spiked/.test(s.log.at(-2) ?? s.log.at(-1) ?? "") ? 2 : 3;
  return 4;
}

// ---- Landing ----
async function landing() {
  app.innerHTML = `
    <section class="hero">
      <div>
        <h1>Someone at this table has spiked the ale.</h1>
        <p class="lead">Five players sit down. One of them is secretly the Spiker, knocking out a player each night.
        Each day the table votes someone out. Catch the Spiker before it's down to the last two.</p>
        <p class="muted small">It runs entirely on Gno.land, with no dealer and no server that knows the cards. Zero-knowledge proofs keep every night move secret, even from the chain.
        Five seats, a few minutes a game, and a refundable 0.5 testnet GNOT bond.</p>
      </div>
      <div class="panel">
        <h2>Play against the house</h2>
        <p class="muted">You and four house bots, ours and labelled. Each bot plays only from its own card, but the server running all four could work out yours from theirs: play the house to learn, and play people for a fair game.</p>
        <div class="choices">
          <button class="primary" id="play-burner">Play with no wallet</button>
          <button id="play-adena">Play with Adena</button>
        </div>
        <p class="small muted" style="margin-top:10px">No wallet: this browser makes a throwaway key and the house sponsor funds the seat. Adena: your own wallet and testnet GNOT. You approve once, when you sit down; that approval also lets this tab sign your later moves for this game only, for four hours.</p>
        <p class="status" id="say"></p>
      </div>
    </section>
    <section class="panel howto">
      <h2>How to play</h2>
      ${RULES_HTML}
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
        <p class="sees muted small">Every proof is checked on chain by the game's realm. The relayer forwards proofs and cannot forge or change them, but it does see which connection sent each one.</p>
      </section>
    </div>`;
  const say = (t, err) => { const el = document.getElementById("say"); el.textContent = t; el.className = err ? "status err" : "status"; };
  const play = async (kind) => {
    try {
      say(kind === "adena" ? "Connecting Adena…" : "Making your throwaway key…");
      await useWallet(kind);
      if (kind === "burner") await fundBurnerIfNeeded(say);
      // Already seated at a game that is still running? Go back to it rather than take a new seat.
      const mine = await myOpenTable(await wallet.address()).catch(() => null);
      if (mine !== null) {
        location.hash = `#/t/${mine}`;
        return;
      }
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
        <td><a href="#/t/${t.id}">${t.phase === PHASE.OPEN ? "Look" : "Watch"}</a>${t.phase >= PHASE.NIGHT && t.phase <= PHASE.OVER ? ` · <a href="#/verify/${t.id}">Verify</a>` : ""}</td></tr>`).join("")}
      </tbody></table>` : `<p class="muted">No tables yet.</p>`;
  } catch (e) {
    document.getElementById("tables").innerHTML = `<p class="err">Could not read tables: ${esc(e.message)}</p>`;
  }
}

// ---- A table ----
const ROLE_TEXT = {
  0: ["Gnome", "You are on the good side. At night you just sleep. By day, vote out whoever you think is the Spiker. You win when the Spiker is out."],
  1: ["Spiker", "Each night, spike one mug: that player is out unless the Herbalist guarded them. By day, blend in and vote like everyone else. You win on reaching the last two."],
  2: ["Herbalist", "You are on the Gnomes' side. Each night, guard one mug (yours counts). If the Spiker picks it, that player survives. You win when the Spiker is out."],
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
        <section class="panel" id="guide"></section>
        <section class="panel" id="act"></section>
        <section class="panel" id="me"></section>
        <details class="panel rules"><summary>How to play</summary>${RULES_HTML}</details>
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
        if (!busy && seat.hasSecrets()) seat.auto().catch((e) => note("error", friendly(e)));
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
      note("error", `${label}: ${friendly(e)}`);
    } finally {
      busy = false;
      renderAct();
    }
  };

  function renderGuide() {
    const s = state;
    const meIdx = seat ? seat.seatIndex() : -1;
    const alive = meIdx >= 0 && s.seats[meIdx]?.alive;
    const step = stepOf(s);
    const end = s.log.findIndex((l) => /win; everyone reveals/.test(l));
    const story = (end >= 0 ? s.log.slice(0, end + 1) : s.log).filter((l) => /dawn|threw out|no one was|was (a|the) |win;/.test(l));
    const news = story.slice(s.phase >= PHASE.OVER ? -3 : -2).map(plain);
    document.getElementById("guide").innerHTML = `
      <ol class="stepper">${STEPS.map((x, k) => `<li class="${k === step ? "on" : k < step ? "done" : ""}">${x}</li>`).join("")}</ol>
      <p class="now">${esc(nowText(s, alive))}</p>
      ${news.length ? `<ul class="news">${news.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}`;
  }

  // Sitting down: refuse early, in plain words, what the chain would refuse for a fee.
  async function takeSeat() {
    const elsewhere = await myOpenTable(await wallet.address()).catch(() => null);
    if (elsewhere !== null && elsewhere !== id) throw new Error(`You are already playing at table ${elsewhere}. Finish that game first.`);
    const bal = await wallet.balance().catch(() => null);
    if (bal !== null && bal < SEAT_NEEDS) {
      throw new Error(`You need at least ${(SEAT_NEEDS / 1e6).toFixed(1)} testnet GNOT to sit (the 0.5 bond comes back at the end); this wallet has ${(bal / 1e6).toFixed(2)}.`);
    }
    await ensureSeat();
    await seat.sit();
  }

  function render() {
    renderGuide();
    renderFelt();
    renderMe();
    renderAct();
    renderSees();
    document.getElementById("log").innerHTML = state.log.slice().reverse().map((l) => `<li>${esc(plain(l))}</li>`).join("");
  }

  function renderFelt() {
    const s = state;
    const n = s.size;
    const meIdx = seat ? seat.seatIndex() : -1;
    const left = Math.max(0, (s.deadline - height) * BLOCK_SECONDS);
    const clock = s.phase >= PHASE.OVER ? (s.winner === "gnomes" ? "The Gnomes won" : s.winner === "spikers" ? "The Spiker won" : s.winner ? esc(s.winner) : "") :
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
    } else if (meIdx >= 0 && seat && !seat.hasSecrets() && state.phase > PHASE.OPEN) {
      card = `<p class="muted">You hold mug ${meIdx}, but your card's secrets are not in this browser.</p>`;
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
    const lost = seat && meIdx >= 0 && !seat.hasSecrets() && s.phase > PHASE.OPEN && s.phase < PHASE.OVER;
    if (lost) {
      h = `<h3>Your card is not in this browser</h3>
        <p>You sit at mug ${meIdx}, but the secrets behind your card were made in another browser (or this one's site data was cleared). Without them you cannot move.</p>
        <p class="muted">Open the game in the browser you sat down with, or load the backup file you saved with "Back up this table's secrets".</p>
        <div class="choices"><label class="btn primary">Load backup<input type="file" id="import" accept="application/json,.json" hidden></label></div>`;
    } else if (s.phase === PHASE.OPEN && meIdx < 0) {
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
        h = `<h3>Night ${s.round}</h3><p class="muted">Gnomes have no night move: you sleep. Your browser still sends a sleep proof that looks exactly like the Spiker's and the Herbalist's, so nobody can tell who did what.</p>
          <div class="choices"><button class="primary" id="sleep" ${busy ? "disabled" : ""}>Sleep</button></div>`;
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
      const side = s.winner === "spikers" ? "The Spiker" : "The Gnomes and the Herbalist";
      h = `<h3>${s.phase === PHASE.OVER ? (meIdx >= 0 ? (won ? "You won" : "You lost") : `${side} won`) : "Cancelled"}</h3>
        <p class="muted">${s.phase === PHASE.OVER ? (meIdx >= 0 ? `${side} won. ` : "") : `${esc(s.winner)}. `}The realm has paid back every bond.</p>
        <div class="choices"><a class="btn" href="#/">Back to the tavern</a></div>`;
    } else {
      h = `<h3>${esc(PHASE_NAMES[s.phase])}</h3><p class="muted">${meIdx >= 0 ? "You are out of the game. You can keep watching." : "Watching."}</p>`;
    }
    if (expired) h += `<div class="choices"><button id="close" ${busy || !wallet ? "disabled" : ""}>Move the table on</button></div><p class="small muted">The phase has run out of time. Anyone can close it.</p>`;
    if (seat && meIdx >= 0 && seat.hasSecrets()) h += `<p class="small" style="margin-top:12px"><a href="#" id="export">Back up this table's secrets</a></p>`;
    // Redraw only on change, so a click is never lost to a refresh.
    if (el.dataset.html === h) return;
    el.dataset.html = h;
    el.innerHTML = h;

    const on = (sel, f) => el.querySelectorAll(sel).forEach((b) => (b.onclick = f));
    on("#w-burner", () => run("Joining", async () => { await useWallet("burner"); await fundBurnerIfNeeded((t) => note("info", t)); await ensureSeat(); renderAct(); }));
    on("#w-adena", () => run("Joining", async () => { await useWallet("adena"); await ensureSeat(); renderAct(); }));
    on("#sit", () => run("Taking a seat", takeSeat));
    on("#sleep", () => run("Night", () => seat.night(null)));
    on("[data-t]", (e) => { chosen = Number(e.currentTarget.dataset.t); renderAct(); });
    on("#night-go", () => run("Night", async () => { await seat.night(chosen); chosen = null; }));
    on("[data-v]", (e) => { const v = Number(e.currentTarget.dataset.v); run("Vote", () => seat.vote(v)); });
    on("#close", () => run("Closing the phase", () => seat.closePhase()));
    const imp = el.querySelector("#import");
    if (imp) imp.onchange = () => run("Loading the backup", async () => {
      await seat.importSecrets(await imp.files[0].text());
      note("info", "Backup loaded. Your card is back.");
    });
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
    if (s.roles.length) t += `<p><a href="#/verify/${s.id}">Verify the deal yourself</a>: redo the shuffle from public data, no wallet.</p>`;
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
      if (s.phase === PHASE.OPEN && seat.seatIndex() < 0) await run("Taking a seat", takeSeat);
    }
    tick();
  })();
  return { stop: () => (stopped = true) };
}

// ---- Verify the deal ----
async function verifyView(id) {
  app.innerHTML = `<p><a href="#/t/${id}">Back to table ${id}</a></p>
    <section class="panel verify"><h2>Verify the deal at table ${id}</h2>
    <p class="muted">Nobody deals the cards, not even us. Each player commits to a secret seed when they sit, and the shuffle is
    the mix of every seed and every anonymous ticket. This page redoes that shuffle in your browser from public chain data, with no wallet.
    If even one player kept their seed secret until the reveal, nobody could have known or steered the deal.</p>
    <div id="checks"><p class="muted">Reading the table from the chain…</p></div></section>`;
  const el = document.getElementById("checks");
  try {
    const t = await relayer.table(id);
    if (!("dealSeed" in t)) throw new Error("This relayer does not serve the seeds yet.");
    const r = verifyDeal(t);
    if (!r.ready) { el.innerHTML = `<p class="muted">${esc(r.why)}</p>`; return; }
    const all = r.checks.every((c) => c.ok);
    el.innerHTML = `<p class="verdict ${all ? "ok" : "bad"}">${all ? "The deal checks out." : "Something does not add up."}</p>
      <ol class="checks">${r.checks.map((c) => `<li class="${c.ok ? "ok" : "bad"}"><b>${c.ok ? "Pass" : "Fail"}: ${esc(c.name)}.</b> <span class="muted">${esc(c.detail)}</span></li>`).join("")}</ol>
      <p class="small muted">Which seat held which slot stays hidden until that seat opens its ticket. The roles shown here are by ticket slot, as on the chain.</p>
      <p class="small"><a href="${CONFIG.gnoweb}/r/${CONFIG.realm.split("gno.land/r/")[1]}:t/${id}" target="_blank" rel="noopener">See the same table on gnoweb</a></p>`;
  } catch (e) {
    el.innerHTML = `<p class="err">Could not check this table: ${esc(friendly(e))}</p>`;
  }
}

// ---- Routing ----
async function route() {
  view?.stop();
  view = null;
  const m = /^#\/t\/(\d+)(\?join=1)?/.exec(location.hash);
  const v = /^#\/verify\/(\d+)/.exec(location.hash);
  if (m) view = tableView(Number(m[1]), Boolean(m[2]));
  else if (v) await verifyView(Number(v[1]));
  else await landing();
}
window.addEventListener("hashchange", route);
relayer.health().then((h) => (health = h)).catch(() => {});
route();
