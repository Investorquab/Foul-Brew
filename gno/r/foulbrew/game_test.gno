package foulbrew

import (
	"chain"
	"chain/banker"
	"strconv"
	"strings"
	"testing"
)

var (
	self    = chain.PackageAddress("gno.land/r/g1pz0jmxzathsvfgkykscuugcz3vjq7xg5s9p7rw/foulbrew")
	relayer = chain.PackageAddress("test/relayer")
	host    = chain.PackageAddress("test/host")
	lastID  uint64
)

func player(i int) address { return chain.PackageAddress("test/player" + strconv.Itoa(i)) }

// call makes one user call into the realm. The user realm must be set in the same crossing
// frame that crosses into the realm, so every call goes through here.
// Arguments by op: new(n=size, a=invite hash) sit(a=id commit, b=seed commit, c=invite)
// ticket(a=nullifier, b=commit, c=proof) seed(a=seed) night/reveal(a=nullifier, n=action,
// c=proof) vote(n=target) say(a=text).
func call(cur realm, who address, send int64, op string, id uint64, n int, a, b, c string) {
	testing.SetRealm(testing.NewUserRealm(who))
	testing.SetOriginCaller(who)
	if send > 0 {
		testing.SetOriginSend(chain.Coins{{"ugnot", send}})
	} else {
		testing.SetOriginSend(nil)
	}
	switch op {
	case "new":
		lastID = NewTable(cross(cur), n, false, a)
	case "sit":
		Sit(cross(cur), id, a, b, c)
	case "leave":
		Leave(cross(cur), id)
	case "ticket":
		Ticket(cross(cur), id, a, b, c)
	case "seed":
		RevealSeed(cross(cur), id, a)
	case "night":
		NightMove(cross(cur), id, a, n, c)
	case "vote":
		Vote(cross(cur), id, n)
	case "say":
		Say(cross(cur), id, a)
	case "reveal":
		RevealRole(cross(cur), id, a, n, c)
	case "close":
		ClosePhase(cross(cur), id)
	default:
		panic("unknown op " + op)
	}
}

func balance(a address) int64 { return banker.NewReadonlyBanker().GetCoin(a, "ugnot") }

func reset() {
	tables, nextID = nil, 1
}

// seatAll opens table 1 and fills it with the fixture's identities. The bonds are issued to
// the realm by hand because a test's origin send moves no coins.
func seatAll(cur realm, t *testing.T) uint64 {
	call(cross(cur), host, 0, "new", 0, 6, "", "", "")
	id := lastID
	for i := 0; i < 6; i++ {
		call(cross(cur), player(i), Bond, "sit", id, 0, gIDs[i], gSeedCommits[i], "")
	}
	testing.IssueCoins(self, chain.Coins{{"ugnot", 6 * Bond}})
	if tables[0].Phase != Tickets {
		t.Fatalf("phase %s after six seats", tables[0].Phase)
	}
	return id
}

func play(cur realm, id uint64, s gStep) {
	switch s.Kind {
	case "ticket":
		call(cross(cur), relayer, 0, "ticket", id, 0, s.Nul, s.Commit, s.Proof)
	case "seed":
		call(cross(cur), player(s.Seat), 0, "seed", id, 0, gSeeds[s.Seat], "", "")
	case "night":
		call(cross(cur), relayer, 0, "night", id, s.Out, s.Nul, "", s.Proof)
	case "vote":
		call(cross(cur), player(s.Seat), 0, "vote", id, s.Target, "", "", "")
	case "reveal":
		call(cross(cur), relayer, 0, "reveal", id, s.Out, s.Nul, "", s.Proof)
	}
}

func TestFullGame(cur realm, t *testing.T) {
	reset()
	id := seatAll(cross(cur), t)
	tb := tables[0]
	before := make([]int64, 6)
	for i := range before {
		before[i] = balance(player(i))
	}
	for k, s := range gSteps {
		play(cross(cur), id, s)
		if s.Kind == "seed" && s.Seat == 5 {
			for i, r := range gRoles {
				if tb.Roles[i] != r {
					t.Fatalf("realm dealt %v, the JS library dealt %v", tb.Roles, gRoles)
				}
			}
			if tb.Phase != Night || tb.Round != 1 {
				t.Fatalf("after the deal: %s %d", tb.Phase, tb.Round)
			}
		}
		_ = k
	}
	if tb.Phase != Over || tb.Winner != "gnomes" {
		t.Fatalf("ended %s, winner %q\n%s", tb.Phase, tb.Winner, Render("t/1"))
	}
	for i := 0; i < 6; i++ {
		if got := balance(player(i)) - before[i]; got != Bond {
			t.Errorf("player %d got %d back, want %d", i, got, Bond)
		}
		if !tb.Seats[i].Revealed {
			t.Errorf("seat %d never revealed", i)
		}
	}
	if !tb.Seats[gSpiker].Revealed || tb.Roles[tb.Seats[gSpiker].Slot] != 1 {
		t.Fatal("the Spiker's reveal did not land")
	}
	page := Render("t/1")
	for _, want := range []string{"the gnomes win", "but the Herbalist saved it", "Spiker"} {
		if !strings.Contains(page, want) {
			t.Errorf("table page lacks %q", want)
		}
	}
}

// stepsUntil plays the fixture up to (not including) the n-th step of a kind.
func stepsUntil(cur realm, id uint64, kind string, n int) int {
	seen := 0
	for k, s := range gSteps {
		if s.Kind == kind {
			if seen == n {
				return k
			}
			seen++
		}
		play(cross(cur), id, s)
	}
	return len(gSteps)
}

// mustFail runs f, which crosses into the realm, and expects it to abort.
// A panic that crosses a realm boundary is only observable through revive.
func mustFail(t *testing.T, name string, f func()) {
	if revive(f) == nil {
		t.Errorf("%s: was accepted", name)
	}
}

func TestSeatingRules(cur realm, t *testing.T) {
	reset()
	call(cross(cur), host, 0, "new", 0, 5, "", "", "")
	id := lastID
	sit := func(who address, send int64, table uint64, idc, seedc, inv string) {
		call(cross(cur), who, send, "sit", table, 0, idc, seedc, inv)
	}
	mustFail(t, "short bond", func() { sit(player(0), Bond-1, id, gIDs[0], gSeedCommits[0], "") })
	mustFail(t, "no bond", func() { sit(player(0), 0, id, gIDs[0], gSeedCommits[0], "") })
	sit(player(0), Bond, id, gIDs[0], gSeedCommits[0], "")
	mustFail(t, "second seat, same address", func() { sit(player(0), Bond, id, gIDs[1], gSeedCommits[1], "") })
	mustFail(t, "same identity twice", func() { sit(player(1), Bond, id, gIDs[0], gSeedCommits[1], "") })
	mustFail(t, "empty identity", func() { sit(player(1), Bond, id, "00000000000000000000", gSeedCommits[1], "") })
	mustFail(t, "table 9", func() { sit(player(1), Bond, 9, gIDs[1], gSeedCommits[1], "") })
	mustFail(t, "4 seats", func() { call(cross(cur), host, 0, "new", 0, 4, "", "", "") })

	// Invite-only table: the hash is sha256("tavern").
	call(cross(cur), host, 0, "new", 0, 5, "34a7065a2e12eb81ff2bafc89c2fa7d3aaabbd9cfce83dcef67b375f7bccc8be", "", "")
	inv := lastID
	mustFail(t, "wrong invite", func() { sit(player(2), Bond, inv, gIDs[2], gSeedCommits[2], "pub") })
	sit(player(2), Bond, inv, gIDs[2], gSeedCommits[2], "tavern")

	// Leaving while the table fills returns the bond.
	testing.IssueCoins(self, chain.Coins{{"ugnot", Bond}})
	b := balance(player(0))
	call(cross(cur), player(0), 0, "leave", id, 0, "", "", "")
	if balance(player(0))-b != Bond || len(tables[0].Seats) != 0 {
		t.Fatal("leave did not refund")
	}
	mustFail(t, "leave twice", func() { call(cross(cur), player(0), 0, "leave", id, 0, "", "", "") })
}

func TestProofsCannotBeReplayedOrMisused(cur realm, t *testing.T) {
	reset()
	id := seatAll(cross(cur), t)
	night := func(nul string, out int, proof string) { call(cross(cur), relayer, 0, "night", id, out, nul, "", proof) }
	k := 0
	for ; gSteps[k].Kind != "night"; k++ {
		s := gSteps[k]
		if k == 1 {
			mustFail(t, "same ticket twice", func() { play(cross(cur), id, gSteps[0]) })
		}
		if s.Kind == "seed" && s.Seat == 0 {
			mustFail(t, "night proof before the deal", func() { night(gSteps[13].Nul, gSteps[13].Out, gSteps[13].Proof) })
		}
		play(cross(cur), id, s)
	}
	n := gSteps[k]
	play(cross(cur), id, n)
	mustFail(t, "same night proof twice", func() { play(cross(cur), id, n) })
	m := gSteps[k+1]
	mustFail(t, "action changed", func() { night(m.Nul, m.Out^1, m.Proof) })
	mustFail(t, "garbage proof", func() { night(m.Nul, m.Out, strings.Repeat("ab", 256)) })
	for _, s := range gSteps {
		if s.Kind == "reveal" {
			mustFail(t, "reveal at night", func() { play(cross(cur), id, s) })
			break
		}
	}
}

func TestNoStalling(cur realm, t *testing.T) {
	// Night: the deadline passes with one proof in; anyone closes it and dawn comes.
	reset()
	id := seatAll(cross(cur), t)
	k := stepsUntil(cross(cur), id, "night", 0)
	play(cross(cur), id, gSteps[k])
	closeIt := func() { call(cross(cur), host, 0, "close", id, 0, "", "", "") }
	mustFail(t, "close before the deadline", closeIt)
	testing.SkipHeights(quick.night + 1)
	closeIt()
	if tables[0].Phase != Day {
		t.Fatalf("night did not end: %s", tables[0].Phase)
	}
	// Day: nobody votes; closing it starts night 2 with nobody thrown out.
	testing.SkipHeights(quick.day + 1)
	closeIt()
	if tables[0].Phase != Night || tables[0].Round != 2 {
		t.Fatalf("day did not end: %s %d", tables[0].Phase, tables[0].Round)
	}
}

func TestTicketsTimeoutRefundsEveryone(cur realm, t *testing.T) {
	reset()
	id := seatAll(cross(cur), t)
	play(cross(cur), id, gSteps[0]) // one ticket of six
	b := balance(player(4))
	testing.SkipHeights(quick.tickets + 1)
	call(cross(cur), host, 0, "close", id, 0, "", "", "")
	if tables[0].Phase != Cancelled || balance(player(4))-b != Bond {
		t.Fatalf("tickets timeout: %s, refund %d", tables[0].Phase, balance(player(4))-b)
	}
	mustFail(t, "close a finished table", func() { call(cross(cur), host, 0, "close", id, 0, "", "", "") })
}

func TestSeedWithheldIsSlashed(cur realm, t *testing.T) {
	reset()
	id := seatAll(cross(cur), t)
	stepsUntil(cross(cur), id, "seed", 5) // seat 5 never reveals its seed
	before, b5 := balance(player(0)), balance(player(5))
	testing.SkipHeights(quick.seeds + 1)
	call(cross(cur), relayer, 0, "close", id, 0, "", "", "")
	if tables[0].Phase != Cancelled {
		t.Fatalf("phase %s", tables[0].Phase)
	}
	if got := balance(player(0)) - before; got != Bond+Bond/5 {
		t.Errorf("an honest seat got %d, want %d", got, Bond+Bond/5)
	}
	if balance(player(5)) != b5 {
		t.Error("the seat that withheld its seed was paid")
	}
}

func TestFallenSeatMustReveal(cur realm, t *testing.T) {
	reset()
	id := seatAll(cross(cur), t)
	k := stepsUntil(cross(cur), id, "reveal", 0) // day 1 throws out a Gnome, who stays silent
	if tables[0].Phase != Reveal {
		t.Fatalf("phase %s", tables[0].Phase)
	}
	fallen := gSteps[k].Seat
	for _, s := range gSteps {
		if s.Kind == "reveal" && s.Seat != fallen {
			mustFail(t, "someone else's reveal", func() { play(cross(cur), id, s) })
			break
		}
	}
	b := balance(player(fallen))
	testing.SkipHeights(quick.reveal + 1)
	call(cross(cur), host, 0, "close", id, 0, "", "", "")
	if tables[0].Phase != Cancelled || balance(player(fallen)) != b {
		t.Fatalf("silent seat not slashed: %s", tables[0].Phase)
	}
}

func TestOnlyLivingSeatsVote(cur realm, t *testing.T) {
	reset()
	id := seatAll(cross(cur), t)
	stepsUntil(cross(cur), id, "vote", 0)
	vote := func(who address, target int) { call(cross(cur), who, 0, "vote", id, target, "", "", "") }
	mustFail(t, "outsider votes", func() { vote(host, 0) })
	mustFail(t, "vote for seat 9", func() { vote(player(0), 9) })
	mustFail(t, "outsider talks", func() { call(cross(cur), host, 0, "say", id, 0, "it was the hat", "", "") })
}

func TestTableTalk(cur realm, t *testing.T) {
	reset()
	id := seatAll(cross(cur), t)
	say := func(i int, text string) { call(cross(cur), player(i), 0, "say", id, 0, text, "", "") }
	mustFail(t, "talk before the day", func() { say(0, "hello") })
	stepsUntil(cross(cur), id, "vote", 0)
	if tables[0].Phase != Day {
		t.Fatalf("phase %s, want Day", tables[0].Phase)
	}
	say(0, "Fern was quiet all night.")
	if got := tables[0].Seats[0].Said; got != "Fern was quiet all night." {
		t.Fatalf("said %q", got)
	}
	mustFail(t, "empty line", func() { say(0, "") })
	mustFail(t, "two lines", func() { say(0, "a\nb") })
	mustFail(t, "141 characters", func() { say(0, strings.Repeat("x", MaxSay+1)) })
	mustFail(t, "not seated", func() { call(cross(cur), host, 0, "say", id, 0, "hi", "", "") })
}
