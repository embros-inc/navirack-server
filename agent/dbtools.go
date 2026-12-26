package main

// Database managers (Adminer, phpMyAdmin) started on demand for the panel.
//
// One container per tool for the whole server, started when someone opens it from the panel and removed
// by the panel after a few idle minutes. No published port, no domain: it joins a network of its own, shared with
// the panel only (the panel proxies it, after checking the user), and the sites' network (to reach the shared
// MariaDB). It never joins the network of the panel's database, nor Coolify's.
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
	"strconv"
	"strings"
	"sync"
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
	Env     map[string]string
}

// Memory a tool may use, and what one request may: an import is read whole by the tool. A ceiling, not a reservation.
var dbToolMemMb = func() int {
	if n, err := strconv.Atoi(os.Getenv("AGENT_DBTOOL_MEMORY_MB")); err == nil && n >= 128 {
		return n
	}
	return 768
}()

var dbTools = map[string]dbToolSpec{
	"adminer": {
		Image: env("AGENT_ADMINER_IMAGE", "adminer:6.3.2"), Port: 8080, MemMb: dbToolMemMb,
		Mounts: func(dir string) []string {
			return []string{"--mount", "type=bind,src=" + dir + ",dst=/navirack,readonly", "--entrypoint", "php"}
		},
		Command: []string{"-d", "display_errors=0", "-d", "expose_php=0", "-d", "memory_limit=224M", "-d", "mysqlnd.net_read_timeout=600", "-S", "0.0.0.0:8080", "-t", "/var/www/html", "/navirack/navirack.php"},
		// PHP's own server handles one request at a time without this: one long query would make everybody wait.
		Env: map[string]string{"PHP_CLI_SERVER_WORKERS": "16"},
	},
	"phpmyadmin": {
		Image: env("AGENT_PHPMYADMIN_IMAGE", "phpmyadmin:5.2.3"), Port: 80, MemMb: dbToolMemMb, RootUser: true,
		Mounts: func(dir string) []string {
			return []string{"--mount", "type=bind,src=" + dir + ",dst=/navirack,readonly",
				"--mount", "type=bind,src=" + filepath.Join(dir, "navirack.ini") + ",dst=/usr/local/etc/php/conf.d/zz-navirack.ini,readonly",
				"--mount", "type=bind,src=" + filepath.Join(dir, "navirack.php") + ",dst=/etc/phpmyadmin/conf.d/navirack.php,readonly"}
		},
	},
}

var dbToolKeyRe = regexp.MustCompile(`^[A-Za-z0-9_-]{32,128}$`)

func dbToolContainer(tool string) string { return "navirack-dbtool-" + tool }

// dbToolHash identifies what a container was started with: the key, the image, the settings and the integration files.
// After an agent update that changes them, the next opening replaces the container.
func dbToolHash(tool, key string) string {
	s, h := dbTools[tool], sha256.New()
	fmt.Fprintf(h, "navirack-dbtool:%s|%s|%d|%v|%v|", key, s.Image, s.MemMb, s.Command, s.Env)
	_ = fs.WalkDir(dbToolFiles, "dbtools/"+tool, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			b, _ := dbToolFiles.ReadFile(p)
			fmt.Fprintf(h, "%s:%d:", p, len(b))
			h.Write(b)
		}
		return err
	})
	return hex.EncodeToString(h.Sum(nil)[:8])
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

// dbToolNetwork: the network between the panel and the tools, and nothing else (no way out: --internal). The panel is
// attached again at each start: updating it creates a new container.
const dbToolNetwork = "navirack-dbtools"

// Both tools can be opened at the same moment: the network is made, and the panel attached, once.
var dbToolNetworkMu sync.Mutex

func (a *Agent) ensureDbToolNetwork() error {
	dbToolNetworkMu.Lock()
	defer dbToolNetworkMu.Unlock()
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"network", "inspect", "-f", `{{index .Labels "` + labelManaged + `"}}|{{range .Containers}}{{.Name}} {{end}}`, dbToolNetwork}, Timeout: 20 * time.Second})
	if err != nil {
		return err
	}
	attached := ""
	if r.ExitCode != 0 {
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"network", "create", "--internal", "--label", labelManaged + "=true", dbToolNetwork}, Timeout: 30 * time.Second}); err != nil {
			return err
		}
	} else {
		label, names, _ := strings.Cut(strings.TrimSpace(string(r.Stdout)), "|")
		if label != "true" {
			return fmt.Errorf("isolation: network %s was not created by Navirack, it is left untouched", dbToolNetwork)
		}
		attached = " " + names + " "
	}
	if strings.Contains(attached, " "+a.cfg.PanelContainer+" ") {
		return nil
	}
	_, err = a.must(Cmd{Name: "docker", Args: []string{"network", "connect", dbToolNetwork, a.cfg.PanelContainer}, Timeout: 30 * time.Second})
	return err
}

func dbToolRunArgs(tool string, s dbToolSpec, dir, envFile, keyHash, network string) []string {
	name := dbToolContainer(tool)
	args := []string{"run", "-d", "--name", name,
		"--label", labelManaged + "=true", "--label", labelRole + "=dbtool", "--label", "navirack.dbtool=" + tool,
		"--label", "navirack.dbtool.key=" + keyHash, "--label", "managed-by=navirack",
		"--env-file", envFile, "--restart", "no", "--stop-timeout", "5",
		"--log-opt", "max-size=2m", "--log-opt", "max-file=1",
		"--network", network, "--network-alias", name}
	args = append(args, limitArgs(1, s.MemMb, 128)...)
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
	name, hash := dbToolContainer(tool), dbToolHash(tool, key)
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
			if err := a.ensureDbToolNetwork(); err != nil {
				return dbToolResult{}, err
			}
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
	vars := map[string]string{"NAVIRACK_DBADMIN_KEY": key}
	for k, v := range s.Env {
		vars[k] = v
	}
	if err := writePrivate(envFile, keyValueFile(vars)); err != nil {
		return dbToolResult{}, err
	}
	if err := a.ensureDbToolNetwork(); err != nil {
		return dbToolResult{}, err
	}
	// The first start may download the image: up to 10 minutes.
	if _, err := a.must(Cmd{Name: "docker", Args: dbToolRunArgs(tool, s, dir, envFile, hash, dbToolNetwork), Timeout: 10 * time.Minute}); err != nil {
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
