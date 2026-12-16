package main

// Database managers (Adminer, phpMyAdmin) started on demand for the panel.
//
// One container per tool for the whole server, started when someone opens it from the panel and removed
// by the panel after a few idle minutes. No published port, no domain: it joins the panel's network
// (the panel proxies it, after checking the user) and the sites' network (to reach the shared MariaDB).
// Every request must carry the key the panel chose when it started the container: anything else on
// these networks, a site container for instance, gets 403 (see dbtools/*/).

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

//go:embed dbtools
var dbToolFiles embed.FS

type dbToolSpec struct {
	Image string
	Port  int
	MemMb int
	// RootUser: the image starts as root and drops to its own user (Apache), so it needs those capabilities.
	RootUser bool
	// Args after the image (command), and the mounts of the integration files (dir: their folder on the host).
	Mounts  func(dir string) []string
	Command []string
}

var dbTools = map[string]dbToolSpec{
	"adminer": {
		Image: env("AGENT_ADMINER_IMAGE", "adminer:6.3.2"), Port: 8080, MemMb: 96,
		Mounts: func(dir string) []string {
			return []string{"--mount", "type=bind,src=" + dir + ",dst=/navirack,readonly", "--entrypoint", "php"}
		},
		Command: []string{"-d", "display_errors=0", "-d", "expose_php=0", "-S", "0.0.0.0:8080", "-t", "/var/www/html", "/navirack/navirack.php"},
	},
	"phpmyadmin": {
		Image: env("AGENT_PHPMYADMIN_IMAGE", "phpmyadmin:5.2.3"), Port: 80, MemMb: 160, RootUser: true,
		Mounts: func(dir string) []string {
			return []string{"--mount", "type=bind,src=" + dir + ",dst=/navirack,readonly",
				"--mount", "type=bind,src=" + filepath.Join(dir, "navirack.ini") + ",dst=/usr/local/etc/php/conf.d/zz-navirack.ini,readonly",
				"--mount", "type=bind,src=" + filepath.Join(dir, "navirack.php") + ",dst=/etc/phpmyadmin/conf.d/navirack.php,readonly"}
		},
	},
}

var dbToolKeyRe = regexp.MustCompile(`^[A-Za-z0-9_-]{32,128}$`)

func dbToolContainer(tool string) string { return "navirack-dbtool-" + tool }

func dbToolKeyHash(key string) string {
	h := sha256.Sum256([]byte("navirack-dbtool:" + key))
	return hex.EncodeToString(h[:8])
}

type dbToolResult struct {
	Host    string `json:"host"`
	Port    int    `json:"port"`
	Started bool   `json:"started"`
}

// writeDbToolFiles copies the integration files of a tool from the agent binary to the host (re-written on
// every start, so an agent update brings the new ones).
func (a *Agent) writeDbToolFiles(tool string) (string, error) {
	dir := filepath.Join(a.cfg.DataDir, "dbtools", tool)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	err := fs.WalkDir(dbToolFiles, "dbtools/"+tool, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := dbToolFiles.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(filepath.Join(dir, filepath.Base(p)), b, 0o644)
	})
	return dir, err
}

// panelNetwork: the network the panel container is on, other than the sites' network.
func (a *Agent) panelNetwork() (string, error) {
	if n := os.Getenv("AGENT_PANEL_NETWORK"); n != "" {
		return n, nil
	}
	r, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", `{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}`, a.cfg.PanelContainer}, Timeout: 20 * time.Second})
	if err != nil {
		return "", fmt.Errorf("panel container %s not found: %w", a.cfg.PanelContainer, err)
	}
	edge := a.ecfg().EdgeNetwork
	for _, n := range strings.Fields(string(r)) {
		if n != edge {
			return n, nil
		}
	}
	return "", errors.New("the panel container has no network of its own")
}

func dbToolRunArgs(tool string, s dbToolSpec, dir, envFile, keyHash, network string) []string {
	name := dbToolContainer(tool)
	args := []string{"run", "-d", "--name", name,
		"--label", labelManaged + "=true", "--label", labelRole + "=dbtool", "--label", "navirack.dbtool=" + tool,
		"--label", "navirack.dbtool.key=" + keyHash, "--label", "managed-by=navirack",
		"--env-file", envFile, "--restart", "no", "--stop-timeout", "5",
		"--log-opt", "max-size=2m", "--log-opt", "max-file=1",
		"--network", network, "--network-alias", name}
	args = append(args, limitArgs(0.5, s.MemMb, 128)...)
	args = append(args, capArgs(s.RootUser)...)
	if s.RootUser {
		args = append(args, "--cap-add", "NET_BIND_SERVICE")
	}
	args = append(args, s.Mounts(dir)...)
	args = append(args, s.Image)
	return append(args, s.Command...)
}

// dbToolStart starts the tool's container with this key, or keeps it when it already runs with it.
func (a *Agent) dbToolStart(tool, key string) (dbToolResult, error) {
	s, ok := dbTools[tool]
	if !ok {
		return dbToolResult{}, fmt.Errorf("unknown database tool %q", tool)
	}
	if !dbToolKeyRe.MatchString(key) {
		return dbToolResult{}, errors.New("invalid key")
	}
	name, hash := dbToolContainer(tool), dbToolKeyHash(key)
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"inspect", "-f",
		`{{index .Config.Labels "` + labelManaged + `"}}|{{index .Config.Labels "navirack.dbtool.key"}}|{{.State.Status}}`, name}, Timeout: 20 * time.Second})
	if err != nil {
		return dbToolResult{}, err
	}
	if r.ExitCode == 0 {
		f := strings.Split(strings.TrimSpace(string(r.Stdout)), "|")
		if len(f) < 3 || f[0] != "true" {
			return dbToolResult{}, fmt.Errorf("isolation: container %s was not created by Navirack, it is left untouched", name)
		}
		if f[1] == hash && f[2] == "running" {
			return dbToolResult{Host: name, Port: s.Port}, nil
		}
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute}); err != nil {
			return dbToolResult{}, err
		}
	}
	dir, err := a.writeDbToolFiles(tool)
	if err != nil {
		return dbToolResult{}, err
	}
	envFile := filepath.Join(a.cfg.DataDir, "dbtools", tool+".env")
	if err := writePrivate(envFile, keyValueFile(map[string]string{"NAVIRACK_DBADMIN_KEY": key})); err != nil {
		return dbToolResult{}, err
	}
	network, err := a.panelNetwork()
	if err != nil {
		return dbToolResult{}, err
	}
	// The first start may download the image: up to 10 minutes.
	if _, err := a.must(Cmd{Name: "docker", Args: dbToolRunArgs(tool, s, dir, envFile, hash, network), Timeout: 10 * time.Minute}); err != nil {
		return dbToolResult{}, err
	}
	if _, err := a.must(Cmd{Name: "docker", Args: []string{"network", "connect", a.ecfg().EdgeNetwork, name}, Timeout: time.Minute}); err != nil {
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute})
		return dbToolResult{}, err
	}
	return dbToolResult{Host: name, Port: s.Port, Started: true}, nil
}

// dbToolStop removes the tool's container (nothing to keep: the panel holds the sessions).
func (a *Agent) dbToolStop(tool string) error {
	if _, ok := dbTools[tool]; !ok {
		return fmt.Errorf("unknown database tool %q", tool)
	}
	name := dbToolContainer(tool)
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"inspect", "-f", `{{index .Config.Labels "` + labelManaged + `"}}`, name}, Timeout: 20 * time.Second})
	if err != nil || r.ExitCode != 0 {
		return err
	}
	if strings.TrimSpace(string(r.Stdout)) != "true" {
		return fmt.Errorf("isolation: container %s was not created by Navirack, it is left untouched", name)
	}
	_, err = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute})
	return err
}

// dbToolRemove uninstalls a tool: its container, then its image (the disk space comes back). The image is
// kept if another container still uses it.
func (a *Agent) dbToolRemove(tool string) error {
	s, ok := dbTools[tool]
	if !ok {
		return fmt.Errorf("unknown database tool %q", tool)
	}
	if err := a.dbToolStop(tool); err != nil {
		return err
	}
	if r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"ps", "-aq", "--filter", "ancestor=" + s.Image}, Timeout: 20 * time.Second}); err == nil && r.ExitCode == 0 && strings.TrimSpace(string(r.Stdout)) != "" {
		return nil
	}
	_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"image", "rm", s.Image}, Timeout: 2 * time.Minute})
	_ = os.RemoveAll(filepath.Join(a.cfg.DataDir, "dbtools", tool))
	_ = os.Remove(filepath.Join(a.cfg.DataDir, "dbtools", tool+".env"))
	return nil
}

// dbToolPull downloads the tool's image ahead of the first opening (when the tool is turned on).
func (a *Agent) dbToolPull(tool string) error {
	s, ok := dbTools[tool]
	if !ok {
		return fmt.Errorf("unknown database tool %q", tool)
	}
	_, err := a.must(Cmd{Name: "docker", Args: []string{"pull", "-q", s.Image}, Timeout: 15 * time.Minute})
	return err
}
