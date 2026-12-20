package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
)

func noOutboundProxy(t *testing.T) {
	for _, k := range []string{"HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"} {
		t.Setenv(k, "")
	}
}

// connect sends a CONNECT through the proxy and returns the status code.
func connect(t *testing.T, p *gitProxy, target, auth string) (int, net.Conn) {
	t.Helper()
	c, err := net.Dial("tcp", p.ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	req := "CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n"
	if auth != "" {
		req += "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(auth)) + "\r\n"
	}
	io.WriteString(c, req+"\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, c
}

func echoServer(t *testing.T) string {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); io.Copy(c, c) }()
		}
	}()
	return ln.Addr().String()
}

// Attack probes: the repository host resolving to a private address when git connects (rebinding), another host than
// the repository's, and a local process without the password.
func TestGitProxyRefusesPrivateTargetsAtConnection(t *testing.T) {
	t.Setenv("AGENT_SSRF_ALLOW", "")
	addr := echoServer(t)
	_, port, _ := net.SplitHostPort(addr)
	p, err := startGitProxy("localhost", port) // "localhost": a name that resolves to 127.0.0.1 when git connects
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	auth := p.user + ":" + p.pass
	if code, _ := connect(t, p, "localhost:"+port, ""); code != http.StatusProxyAuthRequired {
		t.Fatalf("no password: %d", code)
	}
	if code, _ := connect(t, p, "localhost:"+port, "git:wrong"); code != http.StatusProxyAuthRequired {
		t.Fatalf("wrong password: %d", code)
	}
	if code, _ := connect(t, p, "example.com:443", auth); code != http.StatusForbidden {
		t.Fatalf("another host: %d", code)
	}
	if code, _ := connect(t, p, "localhost:"+port, auth); code != http.StatusForbidden {
		t.Fatalf("rebinding to 127.0.0.1 not refused: %d", code)
	}
	if r := p.Refusals(); len(r) == 0 || !strings.Contains(strings.Join(r, " "), "private or local") {
		t.Fatalf("refusals: %v", r)
	}
	// An administrator allowance (an internal GitLab) opens it, and the tunnel relays bytes.
	t.Setenv("AGENT_SSRF_ALLOW", "127.0.0.0/8,::1")
	code, c := connect(t, p, "localhost:"+port, auth)
	if code != http.StatusOK {
		t.Fatalf("allowed target: %d", code)
	}
	io.WriteString(c, "ping")
	buf := make([]byte, 4)
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "ping" {
		t.Fatalf("tunnel: %q %v", buf, err)
	}
	c.Close()
}

// The real git, through the guard: a repository whose name resolves to a private address is never reached.
func TestGitFetchThroughGuardRefusesRebinding(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	noOutboundProxy(t)
	t.Setenv("AGENT_SSRF_ALLOW", "")
	addr := echoServer(t)
	_, port, _ := net.SplitHostPort(addr)
	repo := "https://localhost:" + port + "/team/app.git"
	flags, env, cleanup, err := gitTransportGuard(repo, []net.IP{net.ParseIP("93.184.215.14")}) // what the pre-check saw
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	if !strings.Contains(strings.Join(flags, " "), "http.proxy=http://git:") {
		t.Fatalf("flags: %v", flags)
	}
	args := append(append([]string{}, flags...), "ls-remote", "--", repo)
	cmd := exec.Command("git", args...)
	cmd.Env = append([]string{"GIT_TERMINAL_PROMPT=0", "HOME=" + t.TempDir(), "NO_PROXY=*"}, env...) // a hostile NO_PROXY, emptied by the guard
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Run(); err == nil {
		t.Fatalf("git reached the private address: %s", out.String())
	}
	if !strings.Contains(out.String(), "response 403") {
		t.Fatalf("unexpected git error: %s", out.String())
	}
}

func TestGitTransportGuardFlags(t *testing.T) {
	noOutboundProxy(t)
	flags, env, cleanup, err := gitTransportGuard("git@github.com:team/app.git", nil)
	cleanup()
	if err != nil || strings.Contains(strings.Join(flags, " "), "http.proxy") || !strings.Contains(strings.Join(flags, " "), "http.followRedirects=false") || len(env) != 2 {
		t.Fatalf("ssh: %v %v %v", flags, env, err)
	}
	// Behind an outbound proxy the agent cannot dial directly: git keeps the proxy, pinned by curloptResolve.
	t.Setenv("HTTPS_PROXY", "http://proxy.internal:3128")
	flags, _, cleanup, _ = gitTransportGuard("https://github.com/team/app.git", []net.IP{net.ParseIP("140.82.121.3")})
	cleanup()
	if j := strings.Join(flags, " "); strings.Contains(j, "http.proxy") || !strings.Contains(j, "http.curloptResolve=github.com:443:140.82.121.3") {
		t.Fatalf("outbound proxy: %v", flags)
	}
}

func TestGitDialRefusesPrivateAndRelaysAllowed(t *testing.T) {
	t.Setenv("AGENT_SSRF_ALLOW", "")
	addr := echoServer(t)
	host, port, _ := net.SplitHostPort(addr)
	var out, errb bytes.Buffer
	if code := gitDialMain([]string{"localhost", port}, strings.NewReader(""), &out, &errb); code != 1 || !strings.Contains(errb.String(), "private or local") {
		t.Fatalf("ssh to a private address: %d %s", code, errb.String())
	}
	if code := gitDialMain([]string{"-oProxyCommand=x", "22"}, strings.NewReader(""), &out, &errb); code != 2 {
		t.Fatalf("option as host: %d", code)
	}
	t.Setenv("AGENT_SSRF_ALLOW", host)
	out.Reset()
	if code := gitDialMain([]string{host, port}, strings.NewReader("SSH-2.0-test\n"), &out, &errb); code != 0 || out.String() != "SSH-2.0-test\n" {
		t.Fatalf("allowed: %d %q %s", code, out.String(), errb.String())
	}
}

// And a repository the administrator allowed is really reached through the guard (TLS through the tunnel).
func TestGitFetchThroughGuardReachesAllowedHost(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	noOutboundProxy(t)
	t.Setenv("AGENT_SSRF_ALLOW", "127.0.0.0/8,::1")
	hits := 0
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits++; http.NotFound(w, r) }))
	defer srv.Close()
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "https://"))
	repo := "https://localhost:" + port + "/team/app.git"
	flags, env, cleanup, err := gitTransportGuard(repo, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	cmd := exec.Command("git", append(append(append([]string{}, flags...), "-c", "http.sslVerify=false"), "ls-remote", "--", repo)...)
	cmd.Env = append([]string{"GIT_TERMINAL_PROMPT=0", "HOME=" + t.TempDir()}, env...)
	out, _ := cmd.CombinedOutput()
	if hits == 0 {
		t.Fatalf("the allowed repository was not reached: %s", out)
	}
}
