pragma circom 2.1.6;
include "common.circom";

// Ticket: "I own one of this table's seats, and this is my one ticket."
// Public: ctx (mode 0), seats[3] (packed 80-bit idCommits of the seated players).
// Outputs: nullifier (one per seat per table), commit (80-bit ticket commitment).
template Ticket(N) {
    signal input ctx;
    signal input seats[3];
    signal output nullifier;
    signal output commit;
    signal input idSecret;
    signal input ticketSecret;
    signal input seat;

    component c = Ctx(N); c.ctx <== ctx;
    c.mode === 0;
    component u = Unpack80(3, N); u.packed <== seats;

    component idh = Poseidon(1); idh.inputs[0] <== idSecret;
    component idt = Trunc80(); idt.in <== idh.out;
    component s = Select(N); s.arr <== u.out; s.idx <== seat;
    s.out === idt.out;
    component nz = IsZero(); nz.in <== idt.out; nz.out === 0;

    component n = Poseidon(3);
    n.inputs[0] <== idSecret; n.inputs[1] <== c.tableId; n.inputs[2] <== 1;
    nullifier <== n.out;

    component th = Poseidon(2); th.inputs[0] <== idSecret; th.inputs[1] <== ticketSecret;
    component tt = Trunc80(); tt.in <== th.out;
    commit <== tt.out;
}

component main {public [ctx, seats]} = Ticket(8);
