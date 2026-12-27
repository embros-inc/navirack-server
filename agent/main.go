// navirack-agent — host agent of the shared hosting manager (Navirack).
//
// Runs on the host as root (systemd), listens on a unix socket that is mounted into the panel
// container only, and executes the host-side work the panel asks for: backups (restic), files of
// the site volumes, databases, WP-CLI, malware scans, logs, resource usage, system state, SSH
// events and daily log archives. No network port, no third-party Go dependency.
package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"
	"time"
)

var version = "0.1.0"

// Config is read from the environment (systemd EnvironmentFile=/var/lib/navirack/agent.env).
type Config struct {
	Socket         string // unix socket path
	Token          string // shared secret with the panel (AGENT_TOKEN)
	DataDir        string // /var/lib/navirack
	VolumePattern  string // docker volume holding a site's files, {slug} replaced
	ContainerLabel string // label carrying the environment slug on site containers
	WebRoot        string // web root inside site containers
	WPCLIImage     string // image providing WP-CLI
	MariaDB        string // shared MariaDB container
	MariaDBRootPW  string
	PanelPostgres  string // panel database container
	PanelDB        string // panel database, also its owner role
	PanelContainer string // panel container (its logs are archived)
	DefaultRepoPW  string // password of the default local restic repository
	QuarantineKey  []byte // 32 bytes, AES-256-GCM
	SiteUID        int
	PanelURL       string // join mode (secondary server): the panel's address
	PanelToken     string // join mode: this server's token
	PanelKey       string // join mode: the panel's Ed25519 public key (base64url); calls must be signed with it
	Engine         EngineConfig
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func loadConfig() (*Config, error) {
	adoptLegacyEnv()
	c := &Config{
		Socket:         env("AGENT_SOCKET", "/run/navirack/agent.sock"),
		Token:          os.Getenv("AGENT_TOKEN"),
		DataDir:        env("NAVIRACK_DATA", "/var/lib/navirack"),
		VolumePattern:  env("AGENT_VOLUME_PATTERN", "navirack_vol_{slug}"),
		ContainerLabel: env("AGENT_CONTAINER_LABEL", labelEnv),
		WebRoot:        env("AGENT_WEBROOT", "/var/www/html"),
		WPCLIImage:     env("AGENT_WPCLI_IMAGE", "wordpress:cli"),
		MariaDB:        env("AGENT_MARIADB_CONTAINER", "navirack-mariadb"),
		MariaDBRootPW:  os.Getenv("AGENT_MARIADB_ROOT_PASSWORD"),
		PanelPostgres:  env("AGENT_PANEL_POSTGRES", "navirack-postgres-1"),
		PanelDB:        env("AGENT_PANEL_DB", "navirack"),
		PanelContainer: env("AGENT_PANEL_CONTAINER", "navirack-panel-1"),
		DefaultRepoPW:  os.Getenv("AGENT_REPO_PASSWORD"),
		SiteUID:        33,
		PanelURL:       os.Getenv("AGENT_PANEL_URL"),
		PanelToken:     os.Getenv("AGENT_PANEL_TOKEN"),
		PanelKey:       os.Getenv("AGENT_PANEL_KEY"),
		Engine:         loadEngineConfig(),
	}
	if c.PanelURL != "" {
		// Join mode: no socket; the server token also derives the quarantine key unless one is set.
		if c.Token == "" {
			c.Token = c.PanelToken
		}
	}
	if len(c.Token) < 24 {
		return nil, errors.New("AGENT_TOKEN (or AGENT_PANEL_TOKEN in join mode) missing or shorter than 24 characters")
	}
	if k := os.Getenv("AGENT_QUARANTINE_KEY"); k != "" {
		c.QuarantineKey = deriveKey(k)
	} else {
		c.QuarantineKey = deriveKey(c.Token + ":quarantine")
	}
	return c, nil
}

// Agent bundles the configuration and the command runner (replaced in tests).
type Agent struct {
	cfg *Config
	run Runner

	engOnce sync.Once
	eng     *engineState

	dnsOnce sync.Once
	dns     *dnsResolver // DNS of the sites (resolver.go)

	renameOnce sync.Once
	ren        *renameState // moving a server installed before the rename (rename.go)

	progress progressBook // where the long calls on the sites are at (progress.go)

	moveDumps moveDumpBook // exports waiting for another Navirack server (movesource.go)

	repoMu    sync.Mutex
	repos     map[string]*sync.RWMutex // backup repositories in use (backup.go)
	expected  sync.Map                 // size of the files being sent for an import, by path (uploads.go)
	sites     siteLocks                // calls that replace a site's content, one at a time per site (recover.go)
	ready     sync.Map                 // imports checked, about to replace their site (importer.go)
	retryLock sync.Once
	canRetry  bool // this restic can wait for a lock held by another server
}

type call struct {
	Method string          `json:"method"`
	Args   json.RawMessage `json:"args"`
}

type reply struct {
	OK     bool        `json:"ok"`
	Result interface{} `json:"result,omitempty"`
	Error  string      `json:"error,omitempty"`
}

func (a *Agent) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, reply{OK: true, Result: map[string]string{"version": version}})
	})
	mux.HandleFunc("/v1/stream", func(w http.ResponseWriter, r *http.Request) {
		if a.authorized(w, r) {
			a.serveStream(w, r)
		}
	})
	mux.HandleFunc("/v1/upload", func(w http.ResponseWriter, r *http.Request) {
		if a.authorized(w, r) {
			a.serveUpload(w, r)
		}
	})
	mux.HandleFunc("/v1/call", func(w http.ResponseWriter, r *http.Request) {
		if !a.authorized(w, r) {
			return
		}
		var c call
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<20)).Decode(&c); err != nil {
			writeJSON(w, 400, reply{Error: "invalid request: " + err.Error()})
			return
		}
		started := time.Now()
		res, err := a.dispatch(c.Method, c.Args)
		if err != nil {
			log.Printf("%s failed in %s: %v", c.Method, time.Since(started).Round(time.Millisecond), err)
			writeJSON(w, 200, reply{Error: err.Error()})
			return
		}
		writeJSON(w, 200, reply{OK: true, Result: res})
	})
	return mux
}

// authorized checks the method and the agent token, and answers the error itself.
func (a *Agent) authorized(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodPost {
		writeJSON(w, 405, reply{Error: "POST only"})
		return false
	}
	got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	if subtle.ConstantTimeCompare([]byte(got), []byte(a.cfg.Token)) != 1 {
		writeJSON(w, 401, reply{Error: "invalid token"})
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, code int, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

const agentMemory = 256 << 20

func main() {
	// ssh's ProxyCommand for Git fetches (gitguard.go): before flags, it takes positional arguments.
	if len(os.Args) > 1 && os.Args[1] == "git-dial" {
		os.Exit(gitDialMain(os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
	}
	showVersion := flag.Bool("version", false, "print the version")
	proxyLimits := flag.Bool("proxy-limits", false, "print the proxy's docker options for this server (used by proxy/run.sh)")
	dnsCheckAddr := flag.String("dns-check", "", "check that this DNS server answers from here (used by the agent inside a container's network)")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	if *dnsCheckAddr != "" {
		if err := dnsCheck(*dnsCheckAddr); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if *proxyLimits {
		a := &Agent{cfg: &Config{DataDir: env("NAVIRACK_DATA", "/var/lib/navirack")}, run: execRunner{}}
		fmt.Println(proxyLimitArgs(a.loadCapacity().resolve(a.capacityHost())))
		return
	}
	cfg, err := loadConfig()
	if err != nil {
		log.Fatal(err)
	}
	a := &Agent{cfg: cfg, run: execRunner{}}
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(agentMemory) // memory of a finished job goes back to the sites before the unit's ceiling (MemoryMax=512M)
	}
	a.recoverStart()
	a.startRename()
	go a.sweepSiteTerms()
	go a.startFirewall()
	go a.sweepUploadsLoop()
	go a.startMetadataGuard()
	go a.keepGrantsTight()
	go a.watchContainers(nil)
	go a.watchCertificates(nil)
	go a.watchCapacity(nil)
	go a.watchDNS(nil)
	go a.watchCrowdSec()
	if cfg.PanelURL != "" {
		j, err := newJoiner(a, cfg.PanelURL, cfg.PanelToken)
		if err != nil {
			log.Fatal(err)
		}
		if err := j.pin(cfg.PanelKey); err != nil {
			log.Fatal(err)
		}
		if cfg.PanelKey == "" {
			log.Printf("AGENT_PANEL_KEY not set: calls are not checked against the panel's signature (re-run install.sh --join to pin it)")
		}
		stop := make(chan struct{})
		go func() {
			ch := make(chan os.Signal, 1)
			signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT)
			<-ch
			close(stop)
		}()
		j.loop(stop)
		return
	}
	_ = os.MkdirAll(filepath.Dir(cfg.Socket), 0o755)
	_ = os.Remove(cfg.Socket)
	ln, err := net.Listen("unix", cfg.Socket)
	if err != nil {
		log.Fatal(err)
	}
	// The panel container's user must reach the socket; the token still protects every call.
	_ = os.Chmod(cfg.Socket, 0o666)
	srv := &http.Server{Handler: a.handler(), ReadHeaderTimeout: 10 * time.Second}
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	log.Printf("navirack-agent %s listening on %s", version, cfg.Socket)
	if err := serveUntil(srv, func() error { return srv.Serve(ln) }, stop, stopGrace); err != nil {
		log.Fatal(err)
	}
}
