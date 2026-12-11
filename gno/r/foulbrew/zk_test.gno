package foulbrew

import (
	"encoding/hex"
	"testing"
)

func fxBytes(list []string) [][]byte {
	out := make([][]byte, len(list))
	for i, s := range list {
		out[i], _ = hex.DecodeString(s)
	}
	return out
}

func nul(s string) []byte { return decodeHex(s, 32, "nullifier") }

func TestTicketProof(t *testing.T) {
	c := checkTicket(7, fxBytes(fxSeats), nul(fxTicketNullifier), fxTicketCommit, fxTicketProof)
	if hex.EncodeToString(c) != fxTickets[4] { // seat 2's ticket sits in slot 4
		t.Fatalf("commit %x", c)
	}
}

func TestPoisonProof(t *testing.T) {
	checkMove(7, 1, 1, fxRoles, fxBytes(fxSeats), fxBytes(fxTickets), nul(fxPoisonNullifier), fxPoisonOut, fxPoisonProof)
	if fxPoisonOut != 1*16+5 {
		t.Fatal("unexpected action")
	}
}

func TestSleepProof(t *testing.T) {
	checkMove(7, 1, 1, fxRoles, fxBytes(fxSeats), fxBytes(fxTickets), nul(fxSleepNullifier), fxSleepOut, fxSleepProof)
}

func TestRevealProof(t *testing.T) {
	checkMove(7, 0, 2, fxRoles, fxBytes(fxSeats), fxBytes(fxTickets), nul(fxRevealNullifier), fxRevealOut, fxRevealProof)
	if fxRevealOut != 2*16+4 {
		t.Fatal("unexpected reveal")
	}
}

func mustPanic(t *testing.T, name string, f func()) {
	defer func() {
		if recover() == nil {
			t.Fatalf("%s: accepted", name)
		}
	}()
	f()
}

func TestChangedStatementsRejected(t *testing.T) {
	s, k := fxBytes(fxSeats), fxBytes(fxTickets)
	mustPanic(t, "other target", func() {
		checkMove(7, 1, 1, fxRoles, s, k, nul(fxPoisonNullifier), 1*16+4, fxPoisonProof)
	})
	mustPanic(t, "other night", func() {
		checkMove(7, 2, 1, fxRoles, s, k, nul(fxPoisonNullifier), fxPoisonOut, fxPoisonProof)
	})
	mustPanic(t, "other roles", func() {
		checkMove(7, 1, 1, []uint8{1, 0, 0, 0, 2, 0}, s, k, nul(fxPoisonNullifier), fxPoisonOut, fxPoisonProof)
	})
	dead := fxBytes(fxSeats)
	dead[2] = nil
	mustPanic(t, "dead seat", func() {
		checkMove(7, 1, 1, fxRoles, dead, k, nul(fxPoisonNullifier), fxPoisonOut, fxPoisonProof)
	})
	mustPanic(t, "other table", func() {
		checkTicket(8, s, nul(fxTicketNullifier), fxTicketCommit, fxTicketProof)
	})
}
