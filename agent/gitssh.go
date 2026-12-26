package main

// Private Git repositories over SSH: a deploy key and the host keys it may talk to, both written to a private
// temporary folder outside the build context for the time of the fetch, then removed. Host keys are always
// checked (StrictHostKeyChecking=yes): the panel reads them once with gitHostKeys and stores them with the key.

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type gitSource struct {
	Repo string `json:"repo"`
	Ref  string `json:"ref"`
	// SSHKey: OpenSSH private key of a deploy key (never logged, never in the build context).
	SSHKey string `json:"sshKey,omitempty"`
	// KnownHosts: known_hosts lines of the Git host, required with SSHKey.
	KnownHosts string `json:"knownHosts,omitempty"`
}

var gitHostRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$`)

// gitSSHEnv: environment of the git commands. Without a key, HTTPS only (no prompt, no stored credential).
func gitSSHEnv(g *gitSource) ([]string, func(), error) {
	env := []string{"GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=/bin/true"}
	if g == nil || g.SSHKey == "" {
		// No key: no ssh prompt, and an ssh address still connects only through the guarded dialer (gitguard.go).
		return append(env, "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o ConnectTimeout=20 "+gitDialCommand()), func() {}, nil
	}
	if strings.TrimSpace(g.KnownHosts) == "" {
		return nil, nil, fmt.Errorf("clé de déploiement sans empreinte du serveur Git")
	}
	dir, err := os.MkdirTemp("", "navirack-git-")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { _ = os.RemoveAll(dir) }
	key, kh := filepath.Join(dir, "key"), filepath.Join(dir, "known_hosts")
	if err := os.WriteFile(key, []byte(strings.TrimRight(g.SSHKey, "\n")+"\n"), 0o600); err != nil {
		cleanup()
		return nil, nil, err
	}
	if err := os.WriteFile(kh, []byte(strings.TrimRight(g.KnownHosts, "\n")+"\n"), 0o600); err != nil {
		cleanup()
		return nil, nil, err
	}
	ssh := fmt.Sprintf("ssh -i %s -o IdentitiesOnly=yes -o UserKnownHostsFile=%s -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20 %s", key, kh, gitDialCommand())
	return append(env, "GIT_SSH_COMMAND="+ssh), cleanup, nil
}

// gitHostKeys reads the SSH host keys of a Git server (ssh-keyscan), for the panel to check and store.
func (a *Agent) gitHostKeys(host string, port int) ([]string, error) {
	host = strings.ToLower(strings.TrimSpace(host))
	if !gitHostRe.MatchString(host) {
		return nil, fmt.Errorf("invalid host")
	}
	if port == 0 {
		port = 22
	}
	if port < 1 || port > 65535 {
		return nil, fmt.Errorf("invalid port")
	}
	// The same guard as the fetch: a customer's Git host must not make the server knock on its private network.
	// The scan goes to the address just checked: a name resolved a second time could have become a private one.
	ips, err := resolveAllowedHost(host)
	if err != nil {
		return nil, err
	}
	addr := ips[0].String()
	for _, ip := range ips { // IPv4 first: many servers have no IPv6
		if ip.To4() != nil {
			addr = ip.String()
			break
		}
	}
	out, err := a.must(Cmd{Name: "ssh-keyscan", Args: []string{"-T", "10", "-p", strconv.Itoa(port), "-t", "ed25519,ecdsa,rsa", "--", addr}, Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	// known_hosts form of a host: bare on port 22, [host]:port elsewhere.
	name := host
	if port != 22 {
		name = fmt.Sprintf("[%s]:%d", host, port)
	}
	var keys []string
	for _, l := range strings.Split(string(out), "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		if _, key, ok := strings.Cut(l, " "); ok {
			keys = append(keys, name+" "+key)
		}
	}
	if len(keys) == 0 {
		return nil, fmt.Errorf("no SSH host key from %s:%d", host, port)
	}
	return keys, nil
}
