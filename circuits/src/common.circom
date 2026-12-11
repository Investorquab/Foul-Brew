pragma circom 2.1.6;
include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/bitify.circom";
include "../node_modules/circomlib/circuits/comparators.circom";

// Low 80 bits of a field element, using the strict (alias-checked) bit decomposition.
template Trunc80() {
    signal input in;
    signal output out;
    component b = Num2Bits_strict(); b.in <== in;
    var acc = 0;
    var e = 1;
    for (var i = 0; i < 80; i++) { acc += b.out[i] * e; e += e; }
    out <== acc;
}

// Splits K packed field elements (3 values of 80 bits each, least significant first)
// into N values. Slots past N must be zero.
template Unpack80(K, N) {
    signal input packed[K];
    signal output out[N];
    component b[K];
    for (var k = 0; k < K; k++) {
        b[k] = Num2Bits(240); b[k].in <== packed[k];
        for (var j = 0; j < 3; j++) {
            var v = 0;
            var e = 1;
            for (var i = 0; i < 80; i++) { v += b[k].out[80*j + i] * e; e += e; }
            if (3*k + j < N) { out[3*k + j] <== v; } else { v === 0; }
        }
    }
}

// Picks arr[idx] for a private idx; fails unless 0 <= idx < N.
template Select(N) {
    signal input arr[N];
    signal input idx;
    signal output out;
    component eq[N];
    signal acc[N+1];
    var hit = 0;
    acc[0] <== 0;
    for (var i = 0; i < N; i++) {
        eq[i] = IsEqual(); eq[i].in[0] <== idx; eq[i].in[1] <== i;
        acc[i+1] <== acc[i] + eq[i].out * arr[i];
        hit += eq[i].out;
    }
    hit === 1;
    out <== acc[N];
}

// The context word: tableId (64 bits) | round (16) | mode (4) | roles (2 bits per slot).
template Ctx(N) {
    signal input ctx;
    signal output tableId;
    signal output round;
    signal output mode;
    signal output roles[N];
    component b = Num2Bits(84 + 2*N); b.in <== ctx;
    var t = 0; var e = 1;
    for (var i = 0; i < 64; i++) { t += b.out[i] * e; e += e; }
    tableId <== t;
    var r = 0; e = 1;
    for (var i = 64; i < 80; i++) { r += b.out[i] * e; e += e; }
    round <== r;
    mode <== b.out[80] + 2*b.out[81] + 4*b.out[82] + 8*b.out[83];
    for (var s = 0; s < N; s++) { roles[s] <== b.out[84 + 2*s] + 2*b.out[85 + 2*s]; }
}
