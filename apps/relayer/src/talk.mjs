// What the house bots say at the table. Every line is built from public table facts only (who
// fell or was saved last night, who is pointing at whom), never from a bot's own card, so a bot's
// talk gives away nothing a person at the table could not see. A Spiker bot talks like anyone else.

// The seat names, in seat order. The web app uses the same list (checked by a test).
export const GNOMES = ["Copper", "Fern", "Bess", "Sage", "Goldtooth", "Snooze", "Patch", "Quill"];
export const nameOf = (i) => GNOMES[i % GNOMES.length];

// The latest night's outcome from the table log: { spiked, saved }, each a seat or null.
export function lastNight(log = []) {
  for (let k = log.length - 1; k >= 0; k--) {
    const l = log[k].replace(/^#\d+ /, "");
    let m = /^dawn: mug (\d+) was spiked, but the Herbalist saved it$/.exec(l);
    if (m) return { spiked: null, saved: +m[1] };
    m = /^dawn: mug (\d+) was spiked$/.exec(l);
    if (m) return { spiked: +m[1], saved: null };
    if (/^dawn: /.test(l)) return { spiked: null, saved: null };
  }
  return { spiked: null, saved: null };
}

const pick = (xs, r) => xs[Math.floor(r() * xs.length)];

// A bot's suspect for the day: any other living seat, but not one the Herbalist just saved
// (the Spiker would not spike themselves).
export function chooseSuspect({ me, alive, night }, r = Math.random) {
  const others = alive.filter((k) => k !== me);
  const fresh = others.filter((k) => k !== night.saved);
  return pick(fresh.length ? fresh : others, r);
}

// The line a bot opens the day with. It names its suspect so the table has something to argue about.
export function openingLine({ me, suspect, night, round }, r = Math.random) {
  const S = nameOf(suspect);
  if (night.saved !== null && night.saved === me) {
    return pick([`Someone tried to spike my ale last night! Thank you, Herbalist. I think it was ${S}.`, `My mug was spiked and I am still here. ${S}, was that you?`], r);
  }
  if (night.spiked !== null) {
    const X = nameOf(night.spiked);
    return pick([
      `Poor ${X}. ${S} was sitting closest to that mug.`,
      `${X} is gone and ${S} has not said a word about it.`,
      `Who was near ${X}'s mug last night? I keep coming back to ${S}.`,
    ], r);
  }
  if (night.saved !== null) {
    const X = nameOf(night.saved);
    return pick([
      `Someone went for ${X} last night. Lucky the Herbalist was awake. My eye is on ${S}.`,
      `${X} nearly drank it. Whoever tried that, my money is on ${S}.`,
    ], r);
  }
  return pick(round <= 1
    ? [`First night and nobody fell. I have a feeling about ${S} all the same.`, `Quiet start. ${S}, you look nervous.`]
    : [`A clean night. Too clean. ${S}, anything to say?`, `Nobody fell. Someone is waiting for their moment, and I think it is ${S}.`], r);
}

// The line a bot says as it votes.
export function voteLine({ target, suspect, hitBack }, r = Math.random) {
  const T = nameOf(target);
  if (hitBack) return pick([`${T} is pointing at me. That tells you plenty. I vote ${T}.`, `Funny how ${T} wants me out. I vote ${T}.`], r);
  if (target === suspect) return pick([`I said it this morning: ${T}. That's my vote.`, `My vote is on ${T}.`], r);
  return pick([`Fine, I'll go with the table: ${T}.`, `You've talked me round. ${T} it is.`], r);
}
