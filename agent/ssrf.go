package main

// SSRF guard for the outbound fetches the panel asks the agent to make on a client's behalf
// (Git deployments, archive imports). A client picks the address, so without a guard the host
// agent could be made to reach the server's own private network, another tenant's container, a
// database or a cloud metadata endpoint. Public addresses are allowed; private, loopback and
// link-local addresses are refused unless the administrator re-permits specific ranges in
// AGENT_SSRF_ALLOW (comma-separated IPs or CIDRs, e.g. "10.0.0.0/8" for an internal GitLab).
//
// For the archive download (the Go HTTP client) the check also runs on the IP actually connected to,
// through net.Dialer.Control, so it covers HTTP redirects and DNS rebinding. git runs as its own
// process and does its own networking, so the dialer guard cannot see it: there, redirect-following is
// disabled and the verified IP is pinned (http.followRedirects / http.curloptResolve, see engine.go).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

var ssrfAllow struct {
	mu   sync.Mutex
	raw  string
	set  bool
	nets []*net.IPNet
}

// allowedNets parses AGENT_SSRF_ALLOW, caching the result keyed on the raw value so a changed
// environment is picked up (and the parse is skipped when it is unchanged).
func allowedNets() []*net.IPNet {
	raw := os.Getenv("AGENT_SSRF_ALLOW")
	ssrfAllow.mu.Lock()
	defer ssrfAllow.mu.Unlock()
	if ssrfAllow.set && ssrfAllow.raw == raw {
		return ssrfAllow.nets
	}
	var nets []*net.IPNet
	for _, part := range strings.Split(raw, ",") {
		p := strings.TrimSpace(part)
		if p == "" {
			continue
		}
		if !strings.Contains(p, "/") {
			if strings.Contains(p, ":") {
				p += "/128"
			} else {
				p += "/32"
			}
		}
		if _, n, err := net.ParseCIDR(p); err == nil {
			nets = append(nets, n)
		}
	}
	ssrfAllow.raw, ssrfAllow.set, ssrfAllow.nets = raw, true, nets
	return nets
}

// isPrivateIP reports whether an address must never be reached on a client's behalf: loopback,
// link-local, private (RFC1918, ULA), unspecified, multicast, the CGNAT range and the IPv4 reserved
// ranges, plus NAT64 which can map to IPv4 internals.
func isPrivateIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		switch {
		case ip4[0] == 0 || ip4[0] == 10 || ip4[0] == 127:
			return true
		case ip4[0] == 169 && ip4[1] == 254: // link-local
			return true
		case ip4[0] == 172 && ip4[1] >= 16 && ip4[1] <= 31:
			return true
		case ip4[0] == 192 && ip4[1] == 168:
			return true
		case ip4[0] == 192 && ip4[1] == 0 && ip4[2] == 0: // IETF protocol assignments
			return true
		case ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127: // CGNAT
			return true
		case ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19): // benchmarking
			return true
		case ip4[0] >= 224: // multicast + reserved
			return true
		}
		return false
	}
	if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() || ip.IsPrivate() {
		return true
	}
	// NAT64 (64:ff9b::/96) can carry an embedded IPv4 internal address.
	if len(ip) == net.IPv6len && ip[0] == 0x00 && ip[1] == 0x64 && ip[2] == 0xff && ip[3] == 0x9b {
		return true
	}
	return false
}

// addrAllowed reports whether an IP may be reached: public addresses always, private ones only when
// an administrator re-permitted the range in AGENT_SSRF_ALLOW.
func addrAllowed(ip net.IP) bool {
	if !isPrivateIP(ip) {
		return true
	}
	for _, n := range allowedNets() {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

// checkDialAddr is the net.Dialer.Control hook: it runs on the resolved IP the connection is about
// to use, so redirects and DNS rebinding are re-checked on every connection.
func checkDialAddr(_, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		host = address
	}
	ip := net.ParseIP(host)
	if ip == nil || !addrAllowed(ip) {
		return fmt.Errorf("address refused (private or local): %s", host)
	}
	return nil
}

// guardedDialer dials only addresses that pass checkDialAddr.
func guardedDialer() *net.Dialer {
	return &net.Dialer{Timeout: 30 * time.Second, Control: checkDialAddr}
}

// assertPublicHost resolves a host name and refuses it when every address is private (and none is
// allow-listed). It closes the common case early; the dialer guard is what actually enforces the
// rule at connection time.
func assertPublicHost(host string) error {
	_, err := resolveAllowedHost(host)
	return err
}

// resolveAllowedHost resolves host and returns its addresses only when EVERY one is allowed (public, or
// admin-allow-listed). A single private, loopback or link-local address fails the whole host: this
// matches the panel and stops a mixed public/private DNS record from slipping a private address
// through, since git may connect to any of them. A literal IP is checked directly.
func resolveAllowedHost(host string) ([]net.IP, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		return nil, errors.New("empty host")
	}
	if ip := net.ParseIP(host); ip != nil {
		if !addrAllowed(ip) {
			return nil, fmt.Errorf("address refused (private or local): %s", host)
		}
		return []net.IP{ip}, nil
	}
	ips, err := net.LookupIP(host)
	if err != nil {
		return nil, fmt.Errorf("cannot resolve %q: %w", host, err)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("cannot resolve %q", host)
	}
	for _, ip := range ips {
		if !addrAllowed(ip) {
			return nil, fmt.Errorf("host %q resolves to a private or local address: %s", host, ip)
		}
	}
	return ips, nil
}

// gitHTTPSHardening builds the `-c …` flags that stop git from being steered to a private address
// after the pre-check: redirect-following is disabled, and for an https repo the verified addresses are
// pinned so git does not re-resolve the name (DNS rebinding). curloptResolve needs git ≥ 2.37 (Debian
// bookworm, Ubuntu 24.04); on older git (Ubuntu 22.04, git 2.34) the key is ignored and only
// followRedirects applies, leaving a narrow rebinding window for git-over-https. ssh/scp repos are not
// pinned here (known residual, tracked as an SSRF suite).
func gitHTTPSHardening(repo string, ips []net.IP) []string {
	flags := []string{"-c", "http.followRedirects=false"}
	u, err := url.Parse(strings.TrimSpace(repo))
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || len(ips) == 0 {
		return flags
	}
	port := u.Port()
	if port == "" {
		port = "443"
	}
	addrs := make([]string, 0, len(ips))
	for _, ip := range ips {
		addrs = append(addrs, ip.String())
	}
	return append(flags, "-c", fmt.Sprintf("http.curloptResolve=%s:%s:%s", u.Hostname(), port, strings.Join(addrs, ",")))
}

// gitRepoHost extracts the host from a Git address (https://host/…, ssh://[user@]host[:port]/…,
// or the scp-like user@host:path), so it can be checked before a fetch.
func gitRepoHost(repo string) (string, error) {
	r := strings.TrimSpace(repo)
	switch {
	case strings.HasPrefix(r, "https://"):
		rest := strings.TrimPrefix(r, "https://")
		return hostFromAuthority(rest, "/"), nil
	case strings.HasPrefix(r, "ssh://"):
		rest := strings.TrimPrefix(r, "ssh://")
		return hostFromAuthority(rest, "/"), nil
	case strings.Contains(r, "@") && strings.Contains(r, ":") && !strings.Contains(r, "://"):
		// scp-like: user@host:path
		at := strings.Index(r, "@")
		rest := r[at+1:]
		return hostFromAuthority(rest, ":"), nil
	}
	return "", fmt.Errorf("unsupported git address %q", repo)
}

// hostFromAuthority takes "[user@]host[:port]<sep>…" and returns the bare host (no user, no port).
func hostFromAuthority(s, sep string) string {
	if i := strings.Index(s, sep); i >= 0 {
		s = s[:i]
	}
	if at := strings.LastIndex(s, "@"); at >= 0 {
		s = s[at+1:]
	}
	// strip a :port (but keep an IPv6 literal in brackets intact)
	if strings.HasPrefix(s, "[") {
		if j := strings.Index(s, "]"); j >= 0 {
			return s[1:j]
		}
	}
	if c := strings.LastIndex(s, ":"); c >= 0 && !strings.Contains(s, "]") {
		s = s[:c]
	}
	return s
}

// downloadHTTPS fetches an https URL to dest, refusing non-https, private addresses (unless
// allow-listed) at every hop, and anything over max bytes.
func (a *Agent) downloadHTTPS(src, dest string, max int64) error {
	if !strings.HasPrefix(src, "https://") || strings.ContainsAny(src, " \n\r\x00") {
		return errors.New("invalid URL")
	}
	host, err := gitRepoHost(src)
	if err != nil {
		return err
	}
	if err := assertPublicHost(host); err != nil {
		return err
	}
	tr := &http.Transport{
		DialContext:         guardedDialer().DialContext,
		TLSHandshakeTimeout: 30 * time.Second,
		ForceAttemptHTTP2:   true,
		// No proxy: through a proxy the dialer guard would see the proxy's IP, not the target's, so the
		// SSRF check would be defeated. The download must reach the target directly to be guarded.
		Proxy: nil,
	}
	client := &http.Client{
		Transport: tr,
		Timeout:   2 * time.Hour,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if req.URL.Scheme != "https" {
				return errors.New("non-https redirect refused")
			}
			if len(via) >= 10 {
				return errors.New("too many redirects")
			}
			return nil // the dialer guard re-checks the redirect's address
		},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Hour)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, src, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("download failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download failed: HTTP %d", resp.StatusCode)
	}
	out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	n, cErr := io.Copy(out, io.LimitReader(resp.Body, max+1))
	if closeErr := out.Close(); cErr == nil {
		cErr = closeErr
	}
	if cErr != nil {
		return cErr
	}
	if n > max {
		return fmt.Errorf("archive too large (%d bytes maximum)", max)
	}
	return nil
}
