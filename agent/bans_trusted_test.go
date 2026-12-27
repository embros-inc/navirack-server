package main

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestTrustedAddressesAreNeverBanned(t *testing.T) {
	a := &Agent{cfg: &Config{DataDir: t.TempDir()}}
	if err := os.MkdirAll(filepath.Dir(a.capacityFile()), 0o700); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(capacitySettings{TrustedAddresses: []string{"203.0.113.7", "198.51.100.0/24", "2001:db8::/32"}})
	if err := os.WriteFile(a.capacityFile(), b, 0o600); err != nil {
		t.Fatal(err)
	}
	nets := a.trustedNets()
	for ip, want := range map[string]bool{"203.0.113.7": true, "203.0.113.8": false, "198.51.100.200": true, "2001:db8::1": true, "2001:db9::1": false} {
		if inNets(nets, net.ParseIP(ip)) != want {
			t.Errorf("%s: want trusted=%v", ip, want)
		}
	}
}
