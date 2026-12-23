package main

import (
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestRestartAbandoned(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	now := time.Date(2026, 12, 23, 3, 40, 0, 0, time.UTC)
	state := map[string]string{
		"navirack-mariadb":      "exited|unless-stopped|2026-12-23T03:29:42.140156539Z|failed to create task: no space left on device",
		"navirack-site-stopped": "exited|unless-stopped|2026-12-23T03:00:00Z|",
		"navirack-one-off":      "exited|no|2026-12-23T03:00:00Z|no space left on device",
		"navirack-deploying":    "exited|unless-stopped|2026-12-23T03:39:30Z|port is already allocated",
	}
	started := []string{}
	fr.docker = func(c Cmd) (Result, bool) {
		last := c.Args[len(c.Args)-1]
		switch c.Args[0] {
		case "ps":
			if strings.Contains(strings.Join(c.Args, " "), "label="+labelManaged) {
				return Result{Stdout: []byte("navirack-site-stopped\nnavirack-one-off\nnavirack-deploying\n")}, true
			}
			return Result{Stdout: []byte("navirack-mariadb\n")}, true
		case "inspect":
			return Result{Stdout: []byte(state[last] + "\n")}, true
		case "start":
			started = append(started, last)
			return Result{}, true
		}
		return Result{}, false
	}
	want := []string{"navirack-mariadb"}
	if got := a.restartAbandoned(now); !reflect.DeepEqual(got, want) || !reflect.DeepEqual(started, want) {
		t.Fatalf("started %v, reported %v", started, got)
	}
}
