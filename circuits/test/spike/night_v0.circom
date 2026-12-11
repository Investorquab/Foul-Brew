pragma circom 2.1.6;
include "../../node_modules/circomlib/circuits/poseidon.circom";
include "../../node_modules/circomlib/circuits/comparators.circom";

// Pick arr[idx] for a private idx in [0,N).
template Select(N) {
    signal input arr[N];
    signal input idx;
    signal output out;
    component eq[N];
    signal acc[N+1];
    signal hit[N+1];
    acc[0] <== 0; hit[0] <== 0;
    for (var i = 0; i < N; i++) {
        eq[i] = IsEqual(); eq[i].in[0] <== idx; eq[i].in[1] <== i;
        acc[i+1] <== acc[i] + eq[i].out * arr[i];
        hit[i+1] <== hit[i] + eq[i].out;
    }
    hit[N] === 1;
    out <== acc[N];
}

// Night move for a Foul Brew table of up to N seats.
// Proves: I hold a living seat, my dealt ticket has role R, this is my one move tonight.
template Night(N) {
    // public
    signal input tableId;
    signal input night;
    signal input alive[N];     // idCommit of each living seat, 0 if dead or empty
    signal input regNull[N];   // ticket nullifiers in dealt order
    signal input regCommit[N]; // ticket commitments in dealt order
    signal input roles[N];     // 0 gnome, 1 spiker, 2 herbalist, in dealt order
    signal output nightNullifier;
    signal output kind;        // 0 sleep, 1 poison, 2 protect
    signal output target;      // seat index, or N for none
    // private
    signal input idSecret;
    signal input ticketSecret;
    signal input seat;
    signal input slot;
    signal input act;          // 1 to use my power tonight
    signal input choice;       // seat to target

    component idc = Poseidon(1); idc.inputs[0] <== idSecret;
    component a = Select(N); a.arr <== alive; a.idx <== seat;
    component z = IsZero(); z.in <== idc.out; z.out === 0;
    a.out === idc.out;

    component tn = Poseidon(3); tn.inputs[0] <== idSecret; tn.inputs[1] <== tableId; tn.inputs[2] <== 1;
    component tc = Poseidon(1); tc.inputs[0] <== ticketSecret;
    component rn = Select(N); rn.arr <== regNull; rn.idx <== slot; rn.out === tn.out;
    component rc = Select(N); rc.arr <== regCommit; rc.idx <== slot; rc.out === tc.out;
    component rr = Select(N); rr.arr <== roles; rr.idx <== slot;

    component nn = Poseidon(4); nn.inputs[0] <== idSecret; nn.inputs[1] <== tableId; nn.inputs[2] <== 2; nn.inputs[3] <== night;
    nightNullifier <== nn.out;

    act * (act - 1) === 0;
    component lt = LessThan(8); lt.in[0] <== choice; lt.in[1] <== N; lt.out === 1;
    // kind = act * role (role is 0, 1 or 2)
    kind <== act * rr.out;
    component sleeping = IsZero(); sleeping.in <== kind;
    // target = sleeping ? N : choice
    target <== sleeping.out * (N - choice) + choice;
}

component main {public [tableId, night, alive, regNull, regCommit, roles]} = Night(8);
