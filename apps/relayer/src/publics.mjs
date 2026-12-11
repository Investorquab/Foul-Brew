import * as fb from "../../../circuits/lib/foulbrew.mjs";

const bigHex = (h) => BigInt("0x" + h);

// The public inputs the realm will rebuild for this kind of proof, after the two outputs.
export function expectedPublics(kind, t) {
  if (kind === "ticket") {
    return [fb.packCtx({ tableId: t.id, mode: fb.MODE.TICKET }), ...fb.pack80(t.seats.map((s) => bigHex(s.id)))];
  }
  const night = kind === "night";
  const seats = t.seats.map((s) => (night && !s.alive ? 0n : bigHex(s.id)));
  return [
    fb.packCtx({ tableId: t.id, round: night ? t.round : 0, mode: night ? fb.MODE.NIGHT : fb.MODE.REVEAL, roles: t.roles }),
    ...fb.pack80(seats),
    ...fb.pack80(t.tickets.map(bigHex)),
  ];
}
