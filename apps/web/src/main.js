import "./polyfills.js";
import { Seat, Relayer, PHASE, PHASE_NAMES, ROLE_NAMES, SKIP, BOND, MAX_SAY } from "./core.mjs";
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

// ---- The gnomes at the table: one portrait and name per seat ----
const GNOMES = ["Copper", "Fern", "Bess", "Sage", "Goldtooth", "Snooze", "Patch", "Quill"];
const gnomeName = (i) => GNOMES[i % GNOMES.length];
const portrait = (i) => `art/gnome-0${(i % GNOMES.length) + 1}.webp`;
const CARD_ART = { 0: "art/card-gnome.webp", 1: "art/card-spiker.webp", 2: "art/card-herbalist.webp" };

// ---- Invites: a private table's code lives in its link and in this browser ----
const inviteKey = (id) => `foulbrew/v1/invite/${id}`;
const savedInvite = (id) => localStorage.getItem(inviteKey(id)) ?? "";
function newInviteCode() {
  const abc = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return [...b].map((x) => abc[x % abc.length]).join("");
}
async function sha256hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const inviteLink = (id, code) => `${location.origin}${location.pathname}#/t/${id}${code ? `?invite=${code}` : ""}`;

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
  if (bal >= SEAT_NEEDS) return;
  say("Getting testnet GNOT for your seat from the house sponsor…");
  await relayer.sponsor(await wallet.address());
  for (let i = 0; i < 40; i++) {
    if ((await wallet.balance().catch(() => 0)) >= SEAT_NEEDS) return;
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

// Pick a wallet; a throwaway key gets testnet GNOT from the house if it is short.
async function chooseWallet(kind, say) {
  say(kind === "adena" ? "Connecting Adena…" : "Making your throwaway key…");
  await useWallet(kind);
  if (kind === "burner") await fundBurnerIfNeeded(say);
  return wallet;
}

// ---- Rules, in plain words ----
const RULES_HTML = `
  <ol class="steps">
    <li><b>Everyone gets a secret card.</b> Most players are Gnomes. One is the Herbalist. One is the Spiker (two Spikers at 7 or 8 seats). You see only your own card.</li>
    <li><b>Night.</b> The Spiker picks one mug to spike. The Herbalist picks one mug to guard. Gnomes sleep.
      If the Spiker picks a guarded mug, nothing happens; otherwise that player is out.</li>
    <li><b>Day.</b> Talk it over (on a call, across the room, or in the table talk when the table has it), then vote on who to throw out. Most votes goes out; a tie or a skip throws out nobody.
      Whoever goes out shows their card.</li>
    <li><b>Who wins.</b> Gnomes and the Herbalist win when every Spiker is out.
      The Spikers win once they match the number of everyone else left.</li>
  </ol>
  <p class="small muted">Night and day repeat until one side wins. Everyone's 0.5 testnet GNOT bond comes back at the end.</p>`;

// "The Spiker" at 5 or 6 seats, "The Spikers" at 7 or 8: the deck decides, not a guess.
const spikerSide = (s) => ((s?.roles ?? []).filter((r) => r === 1).length > 1 ? "The Spikers" : "The Spiker");
const winnerText = (s) => (s.winner === "gnomes" ? "The Gnomes and the Herbalist won" : s.winner === "spikers" ? `${spikerSide(s)} won` : esc(s.winner));

// The realm's log lines, said plainly. s, when given, sets Spiker or Spikers.
function plain(line, s) {
  const l = line.replace(/^#\d+ /, "");
  const rules = [
    [/^dawn: mug (\d+) was spiked$/, (m) => `Morning: ${gnomeName(+m[1])} drank the spiked ale and is out.`],
    [/^dawn: mug (\d+) was spiked, but the Herbalist saved it$/, (m) => `Morning: someone spiked ${gnomeName(+m[1])}'s mug, but the Herbalist got there first. ${gnomeName(+m[1])} lives.`],
    [/^dawn: a spiked mug was saved by the Herbalist$/, () => "Morning: someone's mug was spiked, but the Herbalist got there first."],
    [/^dawn: every mug is clean$/, () => "Morning: nobody was spiked."],
    [/^the table threw out mug (\d+)$/, (m) => `The table voted ${gnomeName(+m[1])} out.`],
    [/^no one was thrown out$/, () => "Tie or skip: nobody was thrown out."],
    [/^mug (\d+) was (.+)$/, (m) => `${gnomeName(+m[1])} turns over their card: ${m[2]}.`],
    [/^the (gnomes|spikers) win; everyone reveals$/, (m) => `${m[1] === "gnomes" ? "The Gnomes and the Herbalist" : spikerSide(s)} won. Every card turns over.`],
    [/^night (\d+) falls$/, (m) => `Night ${m[1]} falls.`],
    [/^day (\d+)$/, (m) => `Day ${m[1]}: time to vote.`],
    [/^roles dealt$/, () => "The cards are dealt."],
    [/^seat (\d+) taken$/, (m) => `${gnomeName(+m[1])} sat down.`],
    [/^a seat was given up$/, () => "Someone left the table."],
    [/^table full; tickets open$/, () => "The table is full. Shuffling the cards."],
    [/^all tickets in; seats reveal their seeds$/, () => "Cards shuffled. Dealing."],
  ];
  for (const [re, f] of rules) {
    const m = re.exec(l);
    if (m) return f(m);
  }
  return l.charAt(0).toUpperCase() + l.slice(1);
}

// Where the game is, in words that match the table and the steps above it.
const STEPS = ["Seats", "Shuffle", "Night", "Day", "Result"];
function stepOf(s) {
  if (s.phase === PHASE.OPEN) return 0;
  if (s.phase <= PHASE.SEEDS) return 1;
  if (s.phase === PHASE.NIGHT) return 2;
  if (s.phase === PHASE.DAY) return 3;
  if (s.phase === PHASE.REVEAL) return /spiked/.test(s.log.at(-2) ?? s.log.at(-1) ?? "") ? 2 : 3;
  return 4;
}
function stageName(s) {
  switch (s.phase) {
    case PHASE.OPEN: return "Taking seats";
    case PHASE.TICKETS:
    case PHASE.SEEDS: return "Shuffling";
    case PHASE.NIGHT: return `Night ${s.round}`;
    case PHASE.DAY: return `Day ${s.round}`;
    case PHASE.REVEAL: return "A card turns over";
    case PHASE.END: return "Cards on the table";
    case PHASE.OVER: return "Game over";
    default: return "Cancelled";
  }
}
// How far the current step has got: [done, of, what].
function progressOf(s) {
  const alive = s.seats.filter((x) => x.alive).length;
  switch (s.phase) {
    case PHASE.OPEN: return [s.seats.length, s.size, "seats taken"];
    case PHASE.TICKETS: return [s.tickets.length, s.size, "anonymous tickets in"];
    case PHASE.SEEDS: return [s.seats.filter((x) => x.seed).length, s.size, "seeds revealed"];
    case PHASE.NIGHT: return [s.proofs, alive, "night moves in"];
    case PHASE.DAY: return [s.seats.filter((x) => x.alive && x.vote >= 0).length, alive, "votes in"];
    case PHASE.END: return [s.seats.filter((x) => x.revealed).length, s.size, "cards turned over"];
    default: return null;
  }
}
// One sentence: what is happening, and whether it is waiting on you.
function nowText(s, me, seat) {
  const alive = me >= 0 && s.seats[me]?.alive;
  const left = s.size - s.seats.length;
  switch (s.phase) {
    case PHASE.OPEN:
      return me >= 0 ? `Waiting for ${left} more ${left === 1 ? "player" : "players"}. The game starts by itself when every seat is taken.`
        : `${left} ${left === 1 ? "seat is" : "seats are"} free. Take one to play.`;
    case PHASE.TICKETS:
    case PHASE.SEEDS: return "Every player's browser is shuffling the deck together. Nothing for you to do; it takes about a minute.";
    case PHASE.NIGHT:
      if (!alive) return "Night: the players left act in secret. Morning comes as soon as every one of them has moved.";
      return seat?.nightDone() ? "Your night move is in. Waiting for the others." : "Your move: use your card below.";
    case PHASE.DAY:
      if (!alive) return "Day: the players left argue and vote. The day ends as soon as all of them have voted.";
      return s.seats[me].vote >= 0 ? "Your vote is in. You can change it until everyone has voted." : "Your move: talk it over, then vote below.";
    case PHASE.REVEAL: return `${gnomeName(s.pending)} is out and is turning over their card.`;
    case PHASE.END: return "The game is decided. Every card is turning over.";
    case PHASE.OVER: return "Game over.";
    default: return "This table was cancelled.";
  }
}

// ---- Landing ----
async function landing() {
  app.innerHTML = `
    <section class="hero">
      <div>
        <h1>Someone at this table has spiked the ale.</h1>
        <p class="lead">A party game for 5 to 8 friends. Everyone gets a secret card. Each night the Spiker poisons a mug; each day the table argues and votes someone out.
        Catch the Spiker before the Spiker catches you.</p>
        <p class="pitch"><b>Nobody has to sit out as the narrator.</b> The players' browsers shuffle and deal the cards themselves, and nobody, not even the chain, can tell who made which night move.</p>
        <p class="muted small">Runs on Gno.land. No wallet needed to play.</p>
      </div>
      <div class="fan" aria-hidden="true">
        <img src="${CARD_ART[0]}" alt=""><img src="${CARD_ART[2]}" alt=""><img src="${CARD_ART[1]}" alt="">
      </div>
    </section>
    <div class="portraits" aria-hidden="true">${GNOMES.map((n, i) => `<figure><img src="${portrait(i)}" alt=""><figcaption>${n}</figcaption></figure>`).join("")}</div>
    <div class="grid2 play">
      <section class="panel feature">
        <h2>Host a game for friends</h2>
        <p>Open a private table, send the link to your group, and play over a call or across the room. Friends join from the link, with no wallet and nothing to install.</p>
        <div class="choices"><a class="btn primary" href="#/host">Host a game</a></div>
      </section>
      <section class="panel">
        <h2>Quick game against the house</h2>
        <p>You and four house bots, the fastest way to learn the game.</p>
        <div class="choices">
          <button class="primary" id="play-burner">Play now, no wallet</button>
        </div>
        <p class="small muted">Have the <a href="https://adena.app" target="_blank" rel="noopener">Adena</a> wallet? <a href="#" id="play-adena">Play with Adena instead</a>.
        The bots each play only from their own card, but the server that runs them could in theory work out yours: invite friends for a serious game.</p>
        <p class="status" id="say"></p>
      </section>
    </div>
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
        <h2>Why nobody can cheat</h2>
        <p class="sees">The chain sees who sits where, the bonds and every vote. Each night it sees every move, a spike, a guard or a sleep and the mug it points at, and checks a proof that the move came from <b>some</b> living player holding that card. It never learns which player, so the Spiker stays hidden until their card is turned over.</p>
        <p class="sees muted small">Every proof is checked on chain by the game's realm. The relayer forwards proofs and cannot forge or change them, but it does see which connection sent each one.</p>
      </section>
    </div>`;
  const say = (t, err) => { const el = document.getElementById("say"); el.textContent = t; el.className = err ? "status err" : "status"; };
  const play = async (kind) => {
    try {
      await chooseWallet(kind, say);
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
      say(friendly(e), true);
    }
  };
  document.getElementById("play-burner").onclick = () => play("burner");
  const ad = document.getElementById("play-adena");
  ad.onclick = (e) => { e.preventDefault(); play("adena"); };
  if (!hasAdena()) ad.title = "Install the Adena extension to play with your own wallet";

  try {
    const { tables } = await relayer.tables();
    const shown = tables.filter((t) => !t.invite);
    document.getElementById("tables").innerHTML = shown.length ? `
      <table class="tables"><thead><tr><th>Table</th><th>Seats</th><th>Phase</th><th></th></tr></thead><tbody>
      ${shown.map((t) => `<tr><td>#${t.id}${t.house ? ' <span class="muted small">house</span>' : ""}</td><td>${t.seated}/${t.size}</td>
        <td>${esc(PHASE_NAMES[t.phase])}${t.winner ? ` <span class="muted small">(${esc(t.winner)})</span>` : ""}</td>
        <td><a href="#/t/${t.id}">${t.phase === PHASE.OPEN ? "Look" : "Watch"}</a>${t.phase >= PHASE.NIGHT && t.phase <= PHASE.OVER ? ` · <a href="#/verify/${t.id}">Verify</a>` : ""}</td></tr>`).join("")}
      </tbody></table><p class="small muted">Private tables are not listed; they are reached by their link.</p>` : `<p class="muted">No open tables right now.</p>`;
  } catch (e) {
    document.getElementById("tables").innerHTML = `<p class="err">Could not read tables: ${esc(e.message)}</p>`;
  }
}

// ---- Hosting a table for friends ----
function hostView() {
  let size = 5;
  app.innerHTML = `
    <p><a href="#/">Back to the tavern</a></p>
    <section class="panel host">
      <h2>Host a game for friends</h2>
      <p>The house opens a private table for you. You sit down first, then send the link to your friends. The game starts by itself once every seat is taken.</p>
      <h3>How many players?</h3>
      <div class="choices" id="sizes">${[5, 6, 7, 8].map((n) => `<button data-n="${n}">${n}</button>`).join("")}</div>
      <p class="small muted" id="size-note"></p>
      <h3>How do you want to play?</h3>
      <div class="choices">
        <button class="primary" id="host-burner">No wallet</button>
        <button id="host-adena">With Adena</button>
      </div>
      <p class="small muted">No wallet: this browser makes a throwaway key and the house gives it testnet GNOT for the bond. Adena: your own wallet; you approve once at the table.</p>
      <p class="small muted">Short of players? Once you are seated you can fill the empty seats with house bots.</p>
      <p class="status" id="say"></p>
    </section>`;
  const say = (t, err) => { const el = document.getElementById("say"); el.textContent = t; el.className = err ? "status err" : "status"; };
  const drawSizes = () => {
    document.querySelectorAll("#sizes button").forEach((b) => b.classList.toggle("chosen", Number(b.dataset.n) === size));
    const spikers = size >= 7 ? "two Spikers" : "one Spiker";
    document.getElementById("size-note").textContent = `${size} players: ${size - (size >= 7 ? 3 : 2)} Gnomes, one Herbalist and ${spikers}.`;
  };
  document.querySelectorAll("#sizes button").forEach((b) => (b.onclick = () => { size = Number(b.dataset.n); drawSizes(); }));
  drawSizes();
  const go = async (kind) => {
    try {
      await chooseWallet(kind, say);
      const mine = await myOpenTable(await wallet.address()).catch(() => null);
      if (mine !== null) throw new Error(`You are already playing at table ${mine}. Finish that game first.`);
      const code = newInviteCode();
      say("Opening your table…");
      const { table } = await relayer.host(size, await sha256hex(code));
      localStorage.setItem(inviteKey(table), code);
      location.hash = `#/t/${table}?invite=${code}&join=1`;
    } catch (e) {
      say(friendly(e), true);
    }
  };
  document.getElementById("host-burner").onclick = () => go("burner");
  document.getElementById("host-adena").onclick = () => go("adena");
}

// ---- A table ----
const ROLE_TEXT = {
  0: ["Gnome", "You are on the good side. At night you just sleep. By day, vote out whoever you think is the Spiker. You win when the Spiker is out."],
  1: ["Spiker", "Each night, spike one mug: that player is out unless the Herbalist guarded them. By day, blend in and vote like everyone else. You win on reaching the last two."],
  2: ["Herbalist", "You are on the Gnomes' side. Each night, guard one mug (yours counts). If the Spiker picks it, that player survives. You win when the Spiker is out."],
};

function tableView(id, { join = false, invite = "" } = {}) {
  if (invite) localStorage.setItem(inviteKey(id), invite);
  let seat = null;
  let state = null;
  let height = 0;
  let stopped = false;
  let chosen = null;
  let busy = false;
  const activity = [];
  const heard = []; // { round, seat, text }: every line of table talk seen on this page
  const lastLine = {};
  let talkKey = "";

  app.innerHTML = `
    <p><a href="#/">Back to the tavern</a></p>
    <div class="board">
      <div><div class="felt" id="felt"></div></div>
      <div>
        <section class="panel" id="guide"></section>
        <section class="panel" id="act"></section>
        <section class="panel" id="me"></section>
        <section class="panel" id="talk" hidden><h3>Table talk</h3><ol class="talk" id="talk-feed"></ol><div id="talk-form"></div></section>
        <section class="panel" id="recap" hidden></section>
        <details class="panel rules"><summary>How to play</summary>${RULES_HTML}</details>
        <details class="panel"><summary>For the curious: what the chain sees</summary><div id="sees" class="sees"></div></details>
        <details class="panel"><summary>Full table log</summary><ol class="log" id="log" reversed></ol></details>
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
    const step = stepOf(s);
    const prog = progressOf(s);
    const end = s.log.findIndex((l) => /win; everyone reveals/.test(l));
    const story = (end >= 0 ? s.log.slice(0, end + 1) : s.log).filter((l) => /dawn|threw out|no one was|was (a|the) |win;/.test(l));
    const news = story.slice(s.phase >= PHASE.OVER ? -3 : -2).map((l) => plain(l, s));
    document.getElementById("guide").innerHTML = `
      <ol class="stepper">${STEPS.map((x, k) => `<li class="${k === step ? "on" : k < step ? "done" : ""}">${x}</li>`).join("")}</ol>
      <p class="now">${esc(nowText(s, meIdx, seat))}</p>
      ${prog ? `<div class="progress" role="progressbar" aria-valuenow="${prog[0]}" aria-valuemax="${prog[1]}"><i style="width:${Math.round((100 * prog[0]) / Math.max(1, prog[1]))}%"></i></div><p class="small muted">${prog[0]} of ${prog[1]} ${prog[2]}</p>` : ""}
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
    await seat.sit(savedInvite(id));
  }

  function render() {
    listen();
    renderGuide();
    renderFelt();
    renderMe();
    renderAct();
    renderTalk();
    renderRecap();
    renderSees();
    document.getElementById("log").innerHTML = state.log.slice().reverse().map((l) => `<li>${esc(plain(l, state))}</li>`).join("");
  }

  // Each seat holds its latest line for the day; keep every new one so the talk reads as a thread.
  function listen() {
    const s = state;
    if (s.phase !== PHASE.DAY) return;
    s.seats.forEach((st, i) => {
      const key = `${s.round}:${i}`;
      if (st.said && lastLine[key] !== st.said) {
        lastLine[key] = st.said;
        heard.push({ round: s.round, seat: i, text: st.said });
      }
    });
  }

  function renderTalk() {
    const s = state;
    const el = document.getElementById("talk");
    const meIdx = seat ? seat.seatIndex() : -1;
    const canTalk = s.phase === PHASE.DAY && meIdx >= 0 && s.seats[meIdx].alive && wallet && (health?.talk || s.slow);
    el.hidden = !(heard.length || canTalk);
    let feed = "", round = 0;
    for (const h of heard) {
      if (h.round !== round) { round = h.round; feed += `<li class="day">Day ${round}</li>`; }
      const bot = health?.bots?.includes(s.seats[h.seat]?.addr);
      feed += `<li><img src="${portrait(h.seat)}" alt=""><div><b>${gnomeName(h.seat)}</b>${h.seat === meIdx ? " <span class=\"muted\">(you)</span>" : bot ? " <span class=\"muted\">(house)</span>" : ""}<br>${esc(h.text)}</div></li>`;
    }
    const feedEl = document.getElementById("talk-feed");
    const html = feed || `<li class="muted">Nobody has spoken yet today. Who do you suspect, and why?</li>`;
    if (feedEl.dataset.html !== html) { feedEl.dataset.html = html; feedEl.innerHTML = html; feedEl.scrollTop = feedEl.scrollHeight; }
    // The form is drawn once per day so a half-typed line survives every refresh.
    const key = canTalk ? `${s.round}` : "";
    if (key === talkKey) return;
    talkKey = key;
    const form = document.getElementById("talk-form");
    form.innerHTML = canTalk ? `<form id="say-form" class="say"><input id="say-text" maxlength="${MAX_SAY}" placeholder="Say something to the table" autocomplete="off" aria-label="Your line"><button class="primary">Say</button></form>
      <p class="small muted">Everyone at the table sees your line, under your name. On a call? Just talk.</p>` : "";
    const f = form.querySelector("#say-form");
    if (f) f.onsubmit = (e) => {
      e.preventDefault();
      const input = f.querySelector("#say-text");
      run("Saying", async () => { await seat.say(input.value); input.value = ""; note("info", "Said."); });
    };
  }

  // After the game: every card face up, then the story night by night.
  function renderRecap() {
    const s = state;
    const el = document.getElementById("recap");
    if (s.phase !== PHASE.OVER) { el.hidden = true; return; }
    const cards = s.seats.map((st, i) => {
      const role = st.revealed ? ROLE_NAMES[s.roles[st.slot]] : "?";
      return `<li><img src="${portrait(i)}" alt=""><span><b>${gnomeName(i)}</b><br><span class="tag role-${role.toLowerCase()}">${esc(role)}</span></span></li>`;
    }).join("");
    let story = "", ended = false;
    for (const raw of s.log) {
      const l = raw.replace(/^#\d+ /, "");
      let m;
      if (ended) continue; // after the win every card turns over: those are shown above
      if ((m = /^night (\d+) falls$/.exec(l))) story += `<li class="day">Night ${m[1]}</li>`;
      else if ((m = /^day (\d+)$/.exec(l))) story += `<li class="day">Day ${m[1]}</li>`;
      else if (/^dawn: |^the table threw out|^no one was thrown out|^mug \d+ was /.test(l)) story += `<li>${esc(plain(l, s))}</li>`;
      else if (/^the (gnomes|spikers) win/.test(l)) { story += `<li><b>${esc(plain(l, s))}</b></li>`; ended = true; }
    }
    const html = `<h3>How it went</h3><ul class="cards-up">${cards}</ul><ol class="story">${story}</ol>`;
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
    el.hidden = false;
  }

  function renderFelt() {
    const s = state;
    const n = s.size;
    const meIdx = seat ? seat.seatIndex() : -1;
    const left = Math.max(0, (s.deadline - height) * BLOCK_SECONDS);
    const clock = s.phase >= PHASE.OVER ? (s.winner ? winnerText(s) : "") :
      height ? (left > 0 ? (s.phase === PHASE.OPEN ? `open for ${left > 5400 ? Math.round(left / 3600) + " h" : Math.round(left / 60) + " min"}` : `at most ${left > 90 ? Math.round(left / 60) + " min" : left + " s"} more`) : "time is up") : "";
    let html = `<div class="center"><div class="muted small">Table ${s.id}${s.round ? ` · round ${s.round}` : ""}</div>
      <div class="phase">${esc(stageName(s))}</div><div class="clock">${clock}</div></div>`;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 2 * Math.PI - Math.PI / 2;
      const x = 50 + 40 * Math.cos(a), y = 50 + 40 * Math.sin(a);
      const st = s.seats[i];
      if (!st) {
        html += `<div class="mug empty" style="left:${x}%;top:${y}%"><div class="cup"><img src="${portrait(i)}" alt=""></div><div class="muted">${gnomeName(i)}</div><span class="tag muted">empty seat</span></div>`;
        continue;
      }
      const bot = health?.bots?.includes(st.addr);
      const role = st.revealed ? ROLE_NAMES[s.roles[st.slot]] : "";
      const vote = s.phase === PHASE.DAY && st.vote >= 0 ? (st.vote === SKIP ? "votes skip" : `votes ${gnomeName(st.vote)}`) : "";
      html += `<div class="mug ${i === meIdx ? "me" : ""} ${st.alive ? "" : "out"}" style="left:${x}%;top:${y}%">
        <div class="cup" aria-label="${gnomeName(i)}, seat ${i}"><img src="${portrait(i)}" alt=""></div>
        <div><b>${gnomeName(i)}</b> <span class="muted">${i === meIdx ? "(you)" : bot ? "(house)" : ""}</span></div>
        ${st.alive ? "" : `<span class="tag">out</span>`}
        ${role ? `<span class="tag role-${role.toLowerCase()}">${role}</span>` : ""}
        ${vote ? `<div class="vote">${vote}</div>` : ""}
        ${s.phase === PHASE.DAY && st.said ? `<div class="said" title="${esc(st.said)}">${esc(st.said.length > 46 ? st.said.slice(0, 44) + "…" : st.said)}</div>` : ""}</div>`;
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
      card = `<div class="card ${name.toLowerCase()}"><img class="art" src="${CARD_ART[r]}" alt=""><div><div class="small">Your secret card, known only to this browser</div><h3>${name}</h3><p>${goal}</p></div></div>`;
    } else if (meIdx >= 0 && seat && !seat.hasSecrets() && state.phase > PHASE.OPEN) {
      card = `<p class="muted">You are ${gnomeName(meIdx)}, but your card's secrets are not in this browser.</p>`;
    } else if (meIdx >= 0) {
      card = `<div class="you"><img src="${portrait(meIdx)}" alt=""><p>You are <b>${gnomeName(meIdx)}</b>. Your secret card arrives once the table is full and shuffled.</p></div>`;
    }
    el.hidden = !card && !activity.length;
    el.innerHTML = `${card}
      <ul class="log" style="margin-top:${card ? 12 : 0}px">${activity.map((a) => `<li class="${a.kind === "error" ? "err" : ""}">${esc(a.at)} ${esc(a.text)}</li>`).join("")}</ul>`;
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
        <p>You are ${gnomeName(meIdx)}, but the secrets behind your card were made in another browser (or this one's site data was cleared). Without them you cannot move.</p>
        <p class="muted">Open the game in the browser you sat down with, or load the backup file you saved with "Back up this table's secrets".</p>
        <div class="choices"><label class="btn primary">Load backup<input type="file" id="import" accept="application/json,.json" hidden></label></div>`;
    } else if (s.phase === PHASE.OPEN && meIdx < 0) {
      const full = s.seats.length >= s.size;
      if (s.invite && !savedInvite(id)) {
        h = `<h3>A private table</h3><p class="muted">This table is for invited players. Ask the host for the link.</p>`;
      } else {
        h = `<h3>${s.invite ? "You're invited" : "Take a seat"}</h3>
          <p>${s.seats.length} of ${s.size} seats taken. You put down a 0.5 testnet GNOT bond to sit, and get it back when the game ends.</p>
          <div class="choices">${wallet ? `<button class="primary" id="sit" ${full || busy ? "disabled" : ""}>Sit down</button>` :
          `<button class="primary" id="w-burner" ${full || busy ? "disabled" : ""}>Sit down, no wallet</button><button id="w-adena" ${full || busy ? "disabled" : ""}>Sit down with Adena</button>`}</div>
          ${wallet ? "" : `<p class="small muted">No wallet: this browser makes a throwaway key and the house gives it testnet GNOT for the bond.</p>`}`;
      }
    } else if (s.phase === PHASE.OPEN) {
      const empty = s.size - s.seats.length;
      const code = savedInvite(id);
      const link = inviteLink(id, s.invite ? code : "");
      const bots = health?.bots?.length ?? 0;
      h = `<h3>Invite your friends</h3>
        <p>Send them this link. They open it, pick a way to play and sit down; the game starts when all ${s.size} seats are taken.</p>
        <div class="share"><input id="link" readonly value="${esc(link)}"><button id="copy">Copy link</button></div>
        ${bots && empty <= bots ? `<p class="small muted" style="margin-top:14px">Short of players? The house can take the ${empty} empty ${empty === 1 ? "seat" : "seats"}. Its bots play only from their own cards, but the house could work out yours from theirs, so this is best for friendly games.</p>
        <div class="choices"><button id="fill" ${busy ? "disabled" : ""}>Fill ${empty} ${empty === 1 ? "seat" : "seats"} with house bots</button></div>` : ""}`;
    } else if (s.phase === PHASE.TICKETS || s.phase === PHASE.SEEDS) {
      h = `<h3>The deal</h3><p class="muted">${s.phase === PHASE.TICKETS
        ? `Anonymous tickets: ${s.tickets.length} of ${s.size}. Yours is made in this browser and sent through the relayer.`
        : `Seeds revealed: ${s.seats.filter((x) => x.seed).length} of ${s.size}. The roles are dealt from all of them together.`}</p>`;
    } else if (s.phase === PHASE.NIGHT && alive) {
      const r = seat.role();
      if (seat.nightDone()) {
        h = `<h3>Night ${s.round}</h3><p>Your move is in. Waiting for the others: ${s.proofs} of ${s.seats.filter((x) => x.alive).length}.</p>`;
      } else if (r === 0) {
        h = `<h3>Night ${s.round}</h3><p class="muted">Gnomes have no night move: you sleep. Your browser still sends a proof, like everyone else's, so nobody can tell from the night who holds which card.</p>
          <div class="choices"><button class="primary" id="sleep" ${busy ? "disabled" : ""}>Sleep</button></div>`;
      } else {
        const verb = r === 1 ? "Spike" : "Guard";
        const who = (k) => `${gnomeName(k)}${k === meIdx ? " (you)" : ""}`;
        const targets = r === 2 ? [meIdx, ...others] : others;
        h = `<h3>Night ${s.round}: ${r === 1 ? "whose ale do you spike?" : "whose mug do you guard?"}</h3>
          <div class="choices">${targets.map((k) => `<button data-t="${k}" class="pick ${chosen === k ? "chosen" : ""}"><img src="${portrait(k)}" alt="">${verb} ${who(k)}</button>`).join("")}</div>
          <div class="choices"><button class="primary" id="night-go" ${chosen === null || busy ? "disabled" : ""}>Send</button></div>`;
      }
    } else if (s.phase === PHASE.DAY && alive) {
      const mine = s.seats[meIdx].vote;
      h = `<h3>Day ${s.round}: who is the Spiker?</h3><p class="muted">Talk it over, then vote. Most votes goes out; a tie or a skip sends nobody out.${mine >= 0 ? ` Your vote: ${mine === SKIP ? "skip" : gnomeName(mine)}. You can change it.` : ""}</p>
        <div class="choices">${others.map((k) => `<button data-v="${k}" class="pick ${mine === k ? "chosen" : ""}" ${busy ? "disabled" : ""}><img src="${portrait(k)}" alt="">${gnomeName(k)}</button>`).join("")}<button data-v="${SKIP}" class="${mine === SKIP ? "chosen" : ""}" ${busy ? "disabled" : ""}>Skip</button></div>`;
    } else if (s.phase === PHASE.REVEAL || s.phase === PHASE.END) {
      h = `<h3>${s.phase === PHASE.REVEAL ? `${gnomeName(s.pending)} turns over their card` : "Everyone turns over their card"}</h3><p class="muted">A reveal proof shows which ticket a seat held, so its card becomes public. This takes a few seconds.</p>`;
    } else if (s.phase >= PHASE.OVER) {
      const won = seat && meIdx >= 0 && seat.role() !== null && ((s.winner === "spikers") === (seat.role() === 1));
      h = `<h3>${s.phase === PHASE.OVER ? (meIdx >= 0 ? (won ? "You won" : "You lost") : winnerText(s)) : "Cancelled"}</h3>
        <p class="muted">${s.phase === PHASE.OVER ? (meIdx >= 0 ? `${winnerText(s)}. ` : "") : `${esc(s.winner)}. `}The realm has paid back every bond.</p>
        <div class="choices"><a class="btn" href="#/">Back to the tavern</a></div>`;
    } else {
      h = meIdx >= 0 ? `<h3>You are out</h3><p class="muted">You can keep watching. Your card turns over for everyone to see.</p>` : "";
    }
    if (expired) h += `<div class="choices"><button id="close" ${busy || !wallet ? "disabled" : ""}>Move the table on</button></div><p class="small muted">The phase has run out of time. Anyone can close it.</p>`;
    if (seat && meIdx >= 0 && seat.hasSecrets()) h += `<p class="small" style="margin-top:12px"><a href="#" id="export">Back up this table's secrets</a></p>`;
    // Redraw only on change, so a click is never lost to a refresh.
    el.hidden = !h;
    if (el.dataset.html === h) return;
    el.dataset.html = h;
    el.innerHTML = h;

    const on = (sel, f) => el.querySelectorAll(sel).forEach((b) => (b.onclick = f));
    on("#w-burner", () => run("Taking a seat", async () => { await chooseWallet("burner", (t) => note("info", t)); await takeSeat(); }));
    on("#w-adena", () => run("Taking a seat", async () => { await chooseWallet("adena", (t) => note("info", t)); await takeSeat(); }));
    on("#copy", async () => {
      const input = el.querySelector("#link");
      try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand("copy"); }
      note("info", "Link copied. Send it to your friends.");
    });
    on("#fill", () => run("Bringing in the house", async () => {
      const { seated } = await relayer.fill(id, savedInvite(id));
      note("info", `${seated} house ${seated === 1 ? "bot sat" : "bots sat"} down. The game is starting.`);
    }));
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
    let t = `<p>Seats and bonds: <b>${s.seats.length}</b>. Anonymous tickets: <b>${s.tickets.length}</b>, all sent by the relayer (${esc(relayerAddr)}), so no ticket can be tied to a seat.</p>`;
    if (s.roles.length) {
      const n = (r) => s.roles.filter((x) => x === r).length;
      t += `<p>The deck (public): ${n(0)} Gnomes, ${n(1)} ${n(1) === 1 ? "Spiker" : "Spikers"}, ${n(2)} Herbalist. Who holds which card stays hidden until that card is turned over.</p>`;
    }
    if (s.roles.length) t += `<p><a href="#/verify/${s.id}">Verify the deal yourself</a>: redo the shuffle from public data, no wallet.</p>`;
    if (s.phase === PHASE.NIGHT) t += `<p>Tonight: <b>${s.proofs}</b> of ${s.seats.filter((x) => x.alive).length} night proofs. Each move (spike, guard or sleep, and its mug) is public, and each comes with a proof that a living player holding that card made it, but not which player.</p>`;
    t += `<p class="small"><a href="${CONFIG.gnoweb}/r/${CONFIG.realm.split("gno.land/r/")[1]}:t/${s.id}" target="_blank" rel="noopener">See this table on gnoweb</a></p>`;
    document.getElementById("sees").innerHTML = t;
  }

  // Draw the table straight away; the wallet (which needs the chain) loads alongside.
  tick();
  (async () => {
    const kind = localStorage.getItem("foulbrew/v1/wallet");
    if (!wallet && kind === "burner") await useWallet("burner").catch(() => {});
    if (stopped || !wallet) return;
    await ensureSeat();
    const s = state ?? await relayer.table(id);
    seat.state = s;
    if (state) render();
    if (join && s.phase === PHASE.OPEN && seat.seatIndex() < 0) await run("Taking a seat", takeSeat);
  })().catch((e) => note("error", friendly(e)));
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
  const m = /^#\/t\/(\d+)(?:\?(.*))?$/.exec(location.hash);
  const v = /^#\/verify\/(\d+)/.exec(location.hash);
  const q = new URLSearchParams(m?.[2] ?? "");
  if (m) view = tableView(Number(m[1]), { join: q.get("join") === "1", invite: q.get("invite") ?? "" });
  else if (location.hash === "#/host") hostView();
  else if (v) await verifyView(Number(v[1]));
  else await landing();
}
window.addEventListener("hashchange", route);
relayer.health().then((h) => (health = h)).catch(() => {});
route();
