package main

import (
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
)

// Addresses and nftables sets, shared by the tables Navirack writes.

// defaultInternal: private networks, never limited.
var defaultInternal = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7", "fe80::/10"}

// cloudflareRanges: https://www.cloudflare.com/ips/
var cloudflareRanges = []string{"173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
	"190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14",
	"172.64.0.0/13", "131.0.72.0/22", "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
	"2a06:98c0::/29", "2c0f:f248::/32"}

// parseNets normalizes addresses and networks (v4 and v6), split by family.
func parseNets(list []string) (v4, v6 []netip.Prefix, err error) {
	for _, s := range list {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		var p netip.Prefix
		if strings.Contains(s, "/") {
			if p, err = netip.ParsePrefix(s); err != nil {
				return nil, nil, fmt.Errorf("invalid address or network %q", s)
			}
			p = p.Masked()
		} else {
			a, e := netip.ParseAddr(s)
			if e != nil || a.Zone() != "" {
				return nil, nil, fmt.Errorf("invalid address %q", s)
			}
			p = netip.PrefixFrom(a, a.BitLen())
		}
		if p.Addr().Is4In6() {
			p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96)
		}
		if p.Addr().Is4() {
			v4 = append(v4, p)
		} else {
			v6 = append(v6, p)
		}
	}
	return v4, v6, nil
}

func nftSet(name, typ string, nets []netip.Prefix) string {
	var b strings.Builder
	fmt.Fprintf(&b, "\tset %s {\n\t\ttype %s\n\t\tflags interval\n\t\tauto-merge\n", name, typ)
	if len(nets) > 0 {
		el := make([]string, len(nets))
		for i, n := range nets {
			if n.IsSingleIP() {
				el[i] = n.Addr().String()
			} else {
				el[i] = n.String()
			}
		}
		fmt.Fprintf(&b, "\t\telements = { %s }\n", strings.Join(el, ", "))
	}
	b.WriteString("\t}\n")
	return b.String()
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func netsContain(nets []netip.Prefix, a netip.Addr) bool {
	for _, n := range nets {
		if n.Contains(a) {
			return true
		}
	}
	return false
}
