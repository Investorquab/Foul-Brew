package foulbrew

import (
	"strings"
	"testing"
)

// F-1: one identity commitment must not take two seats, however its hex is written.
// hex.DecodeString accepts upper case, so a text comparison let "ABCD…" past "abcd…".
func TestSecuritySameIdentityAnyCase(cur realm, t *testing.T) {
	reset()
	call(cross(cur), host, 0, "new", 0, 5, "", "", "")
	id := lastID
	call(cross(cur), player(0), Bond, "sit", id, 0, gIDs[0], gSeedCommits[0], "")
	mustFail(t, "same identity, upper case", func() {
		call(cross(cur), player(1), Bond, "sit", id, 0, strings.ToUpper(gIDs[0]), gSeedCommits[1], "")
	})
}
