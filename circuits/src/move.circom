pragma circom 2.1.6;
include "common.circom";

// Move: one statement for night actions (mode 1) and role reveals (mode 2).
// Public: ctx (tableId, round, mode, roles by slot), seats[3] (packed 80-bit idCommits:
// living seats at night, all seats for a reveal), tickets[3] (packed 80-bit ticket commits
// in dealt order).
// Outputs:
//   nullifier = Poseidon(idSecret, tableId, mode, round), one move per seat per round and mode.
//   action: night  -> kind*16 + target; kind = act*role (0 sleep, 1 poison, 2 protect),
//                     target = 15 when kind is 0, else choice (< N)
//           reveal -> seat*16 + slot
// A night proof from a Gnome or a Spiker who passes looks the same as any other sleep.
template Move(N) {
    signal input ctx;
    signal input seats[3];
    signal input tickets[3];
    signal output nullifier;
    signal output action;
    signal input idSecret;
    signal input ticketSecret;
    signal input seat;
    signal input slot;
    signal input act;
    signal input choice;

    component c = Ctx(N); c.ctx <== ctx;
    component us = Unpack80(3, N); us.packed <== seats;
    component ut = Unpack80(3, N); ut.packed <== tickets;

    component idh = Poseidon(1); idh.inputs[0] <== idSecret;
    component idt = Trunc80(); idt.in <== idh.out;
    component s = Select(N); s.arr <== us.out; s.idx <== seat;
    s.out === idt.out;
    component nz = IsZero(); nz.in <== idt.out; nz.out === 0;

    component th = Poseidon(2); th.inputs[0] <== idSecret; th.inputs[1] <== ticketSecret;
    component tt = Trunc80(); tt.in <== th.out;
    component k = Select(N); k.arr <== ut.out; k.idx <== slot;
    k.out === tt.out;
    component r = Select(N); r.arr <== c.roles; r.idx <== slot;

    component n = Poseidon(4);
    n.inputs[0] <== idSecret; n.inputs[1] <== c.tableId; n.inputs[2] <== c.mode; n.inputs[3] <== c.round;
    nullifier <== n.out;

    component isNight = IsEqual(); isNight.in[0] <== c.mode; isNight.in[1] <== 1;
    component isReveal = IsEqual(); isReveal.in[0] <== c.mode; isReveal.in[1] <== 2;
    isNight.out + isReveal.out === 1;

    act * (act - 1) === 0;
    component lt = LessThan(4); lt.in[0] <== choice; lt.in[1] <== N; lt.out === 1;
    signal kind <== act * r.out;
    component sleeping = IsZero(); sleeping.in <== kind;
    signal target <== sleeping.out * (15 - choice) + choice;
    signal nightAction <== kind * 16 + target;
    signal a1 <== isNight.out * nightAction;
    signal a2 <== isReveal.out * (seat * 16 + slot);
    action <== a1 + a2;
}

component main {public [ctx, seats, tickets]} = Move(8);
