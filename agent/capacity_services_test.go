package main

import (
	"strings"
	"testing"
)

func TestServicesFollowTheServer(t *testing.T) {
	small, big := capacityHost{1, 1024}, capacityHost{32, 131072}
	for _, s := range sharedServices {
		if s.auto(small) != s.MinMb {
			t.Errorf("%s: a small server keeps the ceiling of the stack file, got %d", s.Key, s.auto(small))
		}
		if s.auto(big) <= s.MinMb {
			t.Errorf("%s: a large server gives no more", s.Key)
		}
		if err := validateServices(map[string]int{s.Key: s.MinMb}, small); err != nil {
			t.Error(err)
		}
	}
	for _, m := range []map[string]int{{"panel": 100}, {"panel": 200000}, {"panel": -1}, {"other": 512}} {
		if validateServices(m, big) == nil {
			t.Errorf("accepted: %v", m)
		}
	}
}

// A ceiling someone raised by hand is not taken back at the start of the agent, unless the machine no longer has it.
func TestServicesKeepWhatWasGivenByHand(t *testing.T) {
	for _, c := range []struct {
		live string
		keep bool
		want int
	}{{"2147483648", true, 0}, {"2147483648", false, 1}, {"0", true, 0}, {"34359738368", true, 1}} {
		a, f, _ := newTestAgent(t)
		n := 0
		f.docker = func(cmd Cmd) (Result, bool) {
			switch cmd.Args[0] {
			case "ps":
				return Result{Stdout: []byte("p1\tnavirack-panel-1\tnavirack\tpanel\n")}, true
			case "inspect":
				return Result{Stdout: []byte("p1 " + c.live + "\n")}, true
			case "update":
				n++
			}
			return Result{}, true
		}
		if p := a.applyServices(capacityHost{4, 8192}, nil, c.keep); len(p) != 0 || n != c.want {
			t.Errorf("%+v: %d updates, %v", c, n, p)
		}
	}
}

func TestApplyServices(t *testing.T) {
	a, f, _ := newTestAgent(t)
	mem := map[string]string{"p1": "805306368", "m1": "536870912", "b1": "2147483648"}
	f.docker = func(c Cmd) (Result, bool) {
		switch c.Args[0] {
		case "ps":
			return Result{Stdout: []byte("p1\tnavirack-panel-1\tnavirack\tpanel\nm1\tnavirack-stalwart-1\tnavirack\tstalwart\n" +
				"x1\tother-postgres-1\tother\tpostgres\ny1\tpanel\t\t\nb1\tbuildx_buildkit_navirack-builder0\t\t\n")}, true
		case "inspect":
			out := ""
			for _, id := range c.Args[5:] {
				out += id + " " + mem[id] + "\n"
			}
			return Result{Stdout: []byte(out)}, true
		case "update":
			return Result{}, true
		}
		return Result{}, false
	}
	h := capacityHost{4, 8192}
	if p := a.applyServices(h, map[string]int{"mail": 3000}, true); len(p) != 0 {
		t.Fatal(p)
	}
	updates := []string{}
	for _, c := range f.calls {
		if c.Args[0] == "update" {
			updates = append(updates, strings.Join(c.Args, " "))
		}
	}
	// The builder already has its value; another project's database and a container merely named "panel" are not ours.
	want := "update --memory 1024m --memory-swap 1024m p1|update --memory 3000m --memory-swap 3000m m1"
	if got := strings.Join(updates, "|"); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	if l := a.servicesStatus(h, map[string]int{"mail": 3000}); len(l) != 3 || l[1].Key != "mail" || l[1].ValueMb != 3000 || l[1].AutoMb != 1024 {
		t.Errorf("status: %+v", l)
	}
}
