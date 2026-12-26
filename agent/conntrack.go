package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// The kernel keeps a line for each connection that crosses its firewall, two minutes longer than the connection itself,
// and Docker's network needs it. A visit makes one line on the visitor's side and often one on the site's. When the
// table is full, the kernel drops every new connection: all the sites stop answering at once. Its default size (65536
// on a server of 1 to 4 GB, 262144 above) is full after two minutes at 546 or 2184 new connections per second.

const minTracked = 65536 // the default of a small server

// applyTracked sets the size of the table. raise: only make it larger (automatic value), so that a size set by the
// administrator stays.
func applyTracked(want int, raise bool) error {
	file := filepath.Join(procSys, "net/netfilter/nf_conntrack_max")
	read := func(p string) int {
		b, _ := os.ReadFile(p)
		n, _ := strconv.Atoi(strings.TrimSpace(string(b)))
		return n
	}
	now := read(file)
	if now == 0 || want <= 0 || now == want || raise && now > want { // 0: no table on this system
		return nil
	}
	if err := os.WriteFile(file, []byte(strconv.Itoa(want)), 0o644); err != nil {
		return fmt.Errorf("connection table: %w", err)
	}
	// Four lines per bucket at most, or looking a connection up gets slow.
	buckets := filepath.Join(procSys, "net/netfilter/nf_conntrack_buckets")
	if n := read(buckets); n > 0 && n < want/4 {
		_ = os.WriteFile(buckets, []byte(strconv.Itoa(want/4)), 0o644)
	}
	return nil
}

// trackedWarning: the table is nearly full.
func trackedWarning() string {
	read := func(n string) int {
		b, _ := os.ReadFile(filepath.Join(procSys, "net/netfilter", n))
		v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
		return v
	}
	count, size := read("nf_conntrack_count"), read("nf_conntrack_max")
	if size == 0 || count < size/10*8 {
		return ""
	}
	return fmt.Sprintf("connection table nearly full: %d of %d", count, size)
}
