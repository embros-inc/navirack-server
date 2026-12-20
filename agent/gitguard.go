package main

// Git fetches pinned to checked addresses, whatever the git version and the transport (DNS rebinding).
//
// git does its own networking in a sub-process, out of reach of the agent's guarded dialer (ssrf.go). The pre-check
// (resolveAllowedHost) resolves the name once; git resolves it again when it connects, and a name served by an
// attacker's DNS can answer a public address the first time and 127.0.0.1 or 169.254.169.254 the second. Pinning with
// http.curloptResolve needs git ≥ 2.37 and does nothing for ssh. So git connects only through the agent:
//
//   - https: through a local CONNECT proxy (http.proxy), opened for one fetch on 127.0.0.1 with a random password,
//     that accepts only the repository's host and port and dials with the guarded dialer: the address is checked on
//     the connection actually made. NO_PROXY is emptied so that curl cannot bypass it.
//   - ssh: through ProxyCommand, the agent's own binary (`navirack-agent git-dial host port`), which dials with the
//     same guarded dialer and relays the bytes.
//
// When the agent itself must go through an outbound proxy (HTTPS_PROXY in its environment), git keeps using that
// proxy for https (pinning with curloptResolve, git ≥ 2.37): the agent could not reach the repository directly.

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// gitProxy is a CONNECT proxy for one git fetch.
type gitProxy struct {
	ln       net.Listener
	user     string
	pass     string
	target   string // host:port the fetch may reach
	dial     func(ctx context.Context, network, addr string) (net.Conn, error)
	wg       sync.WaitGroup
	closed   chan struct{}
	refusals []string
	mu       sync.Mutex
}

// startGitProxy opens the proxy for host:port. Close it once the fetch is over.
func startGitProxy(host, port string) (*gitProxy, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		ln.Close()
		return nil, err
	}
	p := &gitProxy{ln: ln, user: "git", pass: hex.EncodeToString(b), target: net.JoinHostPort(strings.ToLower(host), port),
		dial: guardedDialer().DialContext, closed: make(chan struct{})}
	go p.serve()
	return p, nil
}

// URL is the value of git's http.proxy (it carries the password: never logged).
func (p *gitProxy) URL() string {
	return "http://" + p.user + ":" + p.pass + "@" + p.ln.Addr().String()
}

func (p *gitProxy) Close() {
	select {
	case <-p.closed:
		return
	default:
	}
	close(p.closed)
	p.ln.Close()
	p.wg.Wait()
}

// Refusals: the connections the proxy refused, for the deployment log.
func (p *gitProxy) Refusals() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.refusals...)
}

func (p *gitProxy) refuse(c net.Conn, code int, why string) {
	p.mu.Lock()
	if len(p.refusals) < 10 {
		p.refusals = append(p.refusals, why)
	}
	p.mu.Unlock()
	extra := ""
	if code == http.StatusProxyAuthRequired {
		extra = "Proxy-Authenticate: Basic realm=\"navirack\"\r\n"
	}
	fmt.Fprintf(c, "HTTP/1.1 %d %s\r\n%sContent-Length: 0\r\nConnection: close\r\n\r\n", code, http.StatusText(code), extra)
}

func (p *gitProxy) serve() {
	for {
		c, err := p.ln.Accept()
		if err != nil {
			return
		}
		p.wg.Add(1)
		go func() {
			defer p.wg.Done()
			p.handle(c)
		}()
	}
}

func (p *gitProxy) handle(c net.Conn) {
	defer c.Close()
	_ = c.SetReadDeadline(time.Now().Add(30 * time.Second))
	br := bufio.NewReader(c)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	if !p.authorized(req.Header.Get("Proxy-Authorization")) {
		p.refuse(c, http.StatusProxyAuthRequired, "proxy authentication")
		return
	}
	if req.Method != http.MethodConnect {
		p.refuse(c, http.StatusMethodNotAllowed, "only CONNECT")
		return
	}
	host, port, err := net.SplitHostPort(req.Host)
	if err != nil || net.JoinHostPort(strings.ToLower(strings.Trim(host, "[]")), port) != p.target {
		p.refuse(c, http.StatusForbidden, "another host than the repository's: "+req.Host)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	up, err := p.dial(ctx, "tcp", req.Host)
	cancel()
	if err != nil {
		p.refuse(c, http.StatusForbidden, err.Error())
		return
	}
	defer up.Close()
	_ = c.SetReadDeadline(time.Time{})
	if _, err := io.WriteString(c, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
		return
	}
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(up, br); closeWrite(up); done <- struct{}{} }()
	go func() { _, _ = io.Copy(c, up); closeWrite(c); done <- struct{}{} }()
	select {
	case <-done:
		<-done
	case <-p.closed:
	}
}

func closeWrite(c net.Conn) {
	if t, ok := c.(*net.TCPConn); ok {
		_ = t.CloseWrite()
	}
}

func (p *gitProxy) authorized(h string) bool {
	const prefix = "Basic "
	if !strings.HasPrefix(h, prefix) {
		return false
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(h, prefix))
	if err != nil {
		return false
	}
	want := p.user + ":" + p.pass
	return subtle.ConstantTimeCompare(raw, []byte(want)) == 1
}

// outboundProxy: whether the agent itself goes through an outbound proxy (then git does too).
func outboundProxy() bool {
	for _, k := range []string{"HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"} {
		if strings.TrimSpace(os.Getenv(k)) != "" {
			return true
		}
	}
	return false
}

// gitDialCommand is ssh's ProxyCommand: the agent's own binary dialing through the guard.
// It goes inside GIT_SSH_COMMAND (read by a shell) as one double-quoted -o argument, and ssh runs it through a shell.
func gitDialCommand() string {
	exe, err := os.Executable()
	if err != nil || exe == "" || strings.ContainsAny(exe, "\"'$`\\%\n ") {
		exe = "navirack-agent"
	}
	return "-o \"ProxyCommand=" + exe + " git-dial %h %p\""
}

// gitDialMain runs `navirack-agent git-dial <host> <port>`: connects to host:port only if every address it reaches
// is allowed (checked on the connection itself), then relays stdin/stdout. Exit code 1 on refusal.
func gitDialMain(args []string, stdin io.Reader, stdout io.Writer, stderr io.Writer) int {
	if len(args) != 2 {
		fmt.Fprintln(stderr, "usage: navirack-agent git-dial <host> <port>")
		return 2
	}
	host := strings.Trim(args[0], "[]")
	port, err := strconv.Atoi(args[1])
	if err != nil || port < 1 || port > 65535 || host == "" || strings.HasPrefix(host, "-") {
		fmt.Fprintln(stderr, "git-dial: invalid host or port")
		return 2
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	c, err := guardedDialer().DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	cancel()
	if err != nil {
		fmt.Fprintf(stderr, "git-dial: %v\n", err)
		return 1
	}
	defer c.Close()
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(c, stdin); closeWrite(c); done <- struct{}{} }()
	go func() { _, _ = io.Copy(stdout, c); done <- struct{}{} }()
	<-done
	<-done
	return 0
}

// gitTransportGuard prepares a fetch of repo: the extra `-c` flags and environment that pin git's connections, and
// a cleanup to run after the fetch. ips are the addresses the pre-check found (used only with an outbound proxy).
func gitTransportGuard(repo string, ips []net.IP) (flags []string, env []string, cleanup func(), err error) {
	cleanup = func() {}
	flags = []string{"-c", "http.followRedirects=false"}
	// ssh (ssh:// and scp-like user@host:path): through the agent's guarded dialer.
	env = []string{"NO_PROXY=", "no_proxy="}
	u, perr := url.Parse(strings.TrimSpace(repo))
	if perr != nil || u.Scheme != "https" || u.Hostname() == "" {
		return flags, env, cleanup, nil
	}
	port := u.Port()
	if port == "" {
		port = "443"
	}
	if outboundProxy() {
		return gitHTTPSHardening(repo, ips), nil, cleanup, nil
	}
	p, err := startGitProxy(u.Hostname(), port)
	if err != nil {
		return nil, nil, nil, err
	}
	flags = append(flags, "-c", "http.proxy="+p.URL(), "-c", "http.proxyAuthMethod=basic")
	return flags, env, p.Close, nil
}
