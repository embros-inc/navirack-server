package main

// Native engine: builds and runs the sites' containers on this server with Docker alone, without
// Coolify. The panel's NativeOrchestrator calls these methods (through the local socket or, for a
// secondary server, through the remote-agent hub).
//
// Isolation: the engine only ever acts on containers, volumes and networks it created itself, which
// carry the label navirack.managed=true (and navirack.env=<slug>). Any other container, Coolify's or the
// host's, is refused even when its name matches. Secrets never reach a command line: the variables
// go through an env file (0600) and the Traefik labels through a label file (0600).
//
// [P-1] Everything here is exercised with a simulated Docker in the tests; the full flow (build,
// swap, Traefik routing, Let's Encrypt) must be checked on a real server.

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Labels carried by everything the native engine creates.
const (
	labelManaged = "navirack.managed"
	labelEnv     = "navirack.env"
	labelRole    = "navirack.role"
	// Coolify's nightly cleanup removes every image no container uses, except those carrying this label: the images
	// kept for rollbacks carry it on a server shared with Coolify. A container inherits its image's labels, and
	// Coolify removes the stopped containers that say "true": the site containers say "false".
	labelCoolifyManaged = "coolify.managed"
	imageRepo           = "navirack-site/" // navirack-site/<slug>:<job id>
	maxJobLines         = 3000
	maxTailLines        = 300 // last lines kept once the log is truncated: the error of a failed build is at the end
)

// EngineConfig is read from the agent's environment (agent.env, written by install.sh).
type EngineConfig struct {
	DNS            []string // DNS servers of the containers; empty: those of the machine (resolver.go)
	EdgeNetwork    string   // network shared by the proxy and the site containers
	ProxyMode      string   // navirack: Navirack's own proxy (navirack-proxy); coolify: Coolify's proxy routes the sites; none
	CoolifyNetwork string   // Coolify's proxy network (interconnection mode)
	EntryHTTP      string   // Traefik entrypoint names and certificate resolver
	EntryHTTPS     string
	CertResolver   string
	RoutesDir      string // proxy's watched directory (file provider): live routes of the sites (Navirack's proxy only)
	// DNS-01 certificate resolver of the proxy, needed by wildcard domains (*.client.com); empty: refused.
	WildcardResolver string
	Builder          string // buildx builder with a low CPU weight (empty: the Docker daemon's own builder)
	KeepImages       int    // images kept per environment for rollbacks
	RedisImage       string
	PostgresImage    string
	HealthTimeout    time.Duration
}

func loadEngineConfig() EngineConfig {
	keep, _ := strconv.Atoi(os.Getenv("AGENT_KEEP_IMAGES"))
	return EngineConfig{
		EdgeNetwork:      os.Getenv("AGENT_EDGE_NETWORK"),
		ProxyMode:        os.Getenv("AGENT_PROXY_MODE"),
		CoolifyNetwork:   os.Getenv("AGENT_COOLIFY_NETWORK"),
		EntryHTTP:        os.Getenv("AGENT_PROXY_ENTRY_HTTP"),
		EntryHTTPS:       os.Getenv("AGENT_PROXY_ENTRY_HTTPS"),
		CertResolver:     os.Getenv("AGENT_PROXY_CERTRESOLVER"),
		RoutesDir:        os.Getenv("AGENT_PROXY_ROUTES_DIR"),
		WildcardResolver: os.Getenv("AGENT_PROXY_WILDCARD_RESOLVER"),
		Builder:          os.Getenv("AGENT_BUILDER"),
		KeepImages:       keep,
		RedisImage:       os.Getenv("AGENT_REDIS_IMAGE"),
		PostgresImage:    os.Getenv("AGENT_POSTGRES_IMAGE"),
	}.withDefaults()
}

// withDefaults fills the unset fields. In interconnection mode the names are those of Coolify's
// proxy configuration: [P-1] entrypoints "http"/"https" and resolver "letsencrypt" to confirm on
// the target Coolify version (they can be overridden in agent.env).
func (c EngineConfig) withDefaults() EngineConfig {
	def := func(v *string, d string) {
		if *v == "" {
			*v = d
		}
	}
	def(&c.ProxyMode, "navirack")
	if c.ProxyMode == legacyProxyMode {
		c.ProxyMode = "navirack"
	}
	def(&c.EdgeNetwork, "navirack-edge")
	def(&c.CoolifyNetwork, "coolify")
	if c.ProxyMode == "coolify" {
		def(&c.EntryHTTP, "http")
		def(&c.EntryHTTPS, "https")
		def(&c.CertResolver, "letsencrypt")
	} else {
		def(&c.EntryHTTP, "web")
		def(&c.EntryHTTPS, "websecure")
		def(&c.CertResolver, "navirackle")
	}
	def(&c.RedisImage, "valkey/valkey:8-alpine")
	def(&c.PostgresImage, "postgres:17-alpine")
	if c.KeepImages < 1 {
		c.KeepImages = 3
	}
	if c.HealthTimeout <= 0 {
		c.HealthTimeout = 2 * time.Minute
	}
	return c
}

// proxyContainer is the reverse proxy serving the sites of this server (its access log is archived).
func (c EngineConfig) proxyContainer() string {
	if c.ProxyMode == "coolify" {
		return "coolify-proxy"
	}
	return "navirack-proxy"
}

// routerNetwork is the network Traefik uses to reach the site containers.
func (c EngineConfig) routerNetwork() string {
	if c.ProxyMode == "coolify" {
		return c.CoolifyNetwork
	}
	return c.EdgeNetwork
}

// ---------------------------------------------------------------------------------------------
// Specification sent by the panel (NativeOrchestrator.deploy).

type engineFile struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

type engineSpec struct {
	Dockerfile string `json:"dockerfile"`
	// ProjectDockerfile: path of the project's own Dockerfile in the fetched repository, built instead of
	// Dockerfile (build mode « dockerfile »). Needs Git.
	ProjectDockerfile string       `json:"projectDockerfile"`
	Files             []engineFile `json:"files"`
	Git               *gitSource   `json:"git"`
	// Registries: credentials of private registries the build pulls from (see registry.go).
	Registries    []registryAuth    `json:"registries,omitempty"`
	Env           map[string]string `json:"env"`
	Domains       []string          `json:"domains"`
	CPU           float64           `json:"cpu"`
	MemoryMb      int               `json:"memoryMb"`
	Port          int               `json:"port"`
	VolumePath    string            `json:"volumePath"`
	HealthPath    string            `json:"healthPath"`
	Middlewares   middlewares       `json:"middlewares"`
	SleepAfterMin int               `json:"sleepAfterMin"`
	RuntimeTag    string            `json:"runtimeTag"`
	// ReleaseCommand / PostDeployCommand: see hooks.go.
	ReleaseCommand    string `json:"releaseCommand,omitempty"`
	PostDeployCommand string `json:"postDeployCommand,omitempty"`
}

type middlewares struct {
	Labels map[string]string `json:"labels"`
	Chain  []string          `json:"chain"`
	// BlockSensitive: the proxy answers 403 to sensitive files (.env, .git, logs, SQL dumps…, see
	// sensitivePaths) before they reach the site, whatever its technology.
	BlockSensitive bool `json:"blockSensitive"`
	// Maintenance: visitors get the site's maintenance page (503), except the allowed addresses (maintenance.go).
	Maintenance *maintenanceSpec `json:"maintenance,omitempty"`
	// Relay: the site moved, its visitors are handed to the new server. RelayFrom: the old server hands its visitors here (relay.go).
	Relay     *relaySpec     `json:"relay,omitempty"`
	RelayFrom *relayFromSpec `json:"relayFrom,omitempty"`
}

// runSpec is what the engine needs to (re)create the site container; stored next to the env file so
// that a rollback recreates the container with the same settings and an older image.
type runSpec struct {
	Image         string      `json:"image"`
	Domains       []string    `json:"domains"`
	CPU           float64     `json:"cpu"`
	MemoryMb      int         `json:"memoryMb"`
	Port          int         `json:"port"`
	VolumePath    string      `json:"volumePath"`
	HealthPath    string      `json:"healthPath"`
	Middlewares   middlewares `json:"middlewares"`
	SleepAfterMin int         `json:"sleepAfterMin"`
	RuntimeTag    string      `json:"runtimeTag"`
	// RoutesAt: last live change of the domains or web rules (engineRoutes); a deployment started before it
	// keeps those routes instead of the ones it was sent.
	RoutesAt int64 `json:"routesAt,omitempty"`
	// Deploy commands of this deployment only (hooks.go): not kept in spec.json.
	ReleaseCommand    string `json:"-"`
	PostDeployCommand string `json:"-"`
	// pinnedTo: address the routes send visitors to during a switch, instead of the site's Docker service. Never stored.
	pinnedTo string
}

var (
	domainRe   = regexp.MustCompile(`^(?i)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$`)
	envKeyRe   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	mountRe    = regexp.MustCompile(`^/[A-Za-z0-9._/-]{1,200}$`)
	healthRe   = regexp.MustCompile(`^/[A-Za-z0-9._~/%?=&+-]{0,200}$`)
	repoRe     = regexp.MustCompile(`^(https://|ssh://|git@)[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]{3,500}$`)
	refRe      = regexp.MustCompile(`^[A-Za-z0-9._/-]{1,200}$`)
	jobIDRe    = regexp.MustCompile(`^j[0-9]{10}-[0-9a-f]{6}$`)
	mwKeyTail  = regexp.MustCompile(`^[a-z0-9]+\.[A-Za-z0-9._-]{1,120}$`)
	mwNameTail = regexp.MustCompile(`^[a-z0-9]{1,30}$`)
	dbPassRe   = regexp.MustCompile(`^[A-Za-z0-9]{16,128}$`)
	tagRe      = regexp.MustCompile(`^[A-Za-z0-9._/:-]{0,200}$`)
)

func noControl(s string) bool { return !strings.ContainsAny(s, "\n\r\x00") }

// validate checks everything that reaches a file, a label or a command line.
func (s *engineSpec) validate(c EngineConfig, slug string, webRoot string) (runSpec, error) {
	r := runSpec{CPU: s.CPU, MemoryMb: s.MemoryMb, Port: s.Port, VolumePath: s.VolumePath, HealthPath: s.HealthPath,
		SleepAfterMin: s.SleepAfterMin, RuntimeTag: s.RuntimeTag, ReleaseCommand: s.ReleaseCommand, PostDeployCommand: s.PostDeployCommand}
	if s.ProjectDockerfile != "" {
		if _, err := projectDockerfilePath(s.ProjectDockerfile); err != nil {
			return r, err
		}
		if s.Git == nil {
			return r, errors.New("the project Dockerfile needs a git source")
		}
	} else if strings.TrimSpace(s.Dockerfile) == "" {
		return r, errors.New("empty Dockerfile")
	}
	if len(s.Dockerfile) > 1<<20 {
		return r, errors.New("Dockerfile too large")
	}
	if len(s.Files) > 50 {
		return r, errors.New("too many files")
	}
	for _, f := range s.Files {
		if _, err := contextPath(f.Path); err != nil {
			return r, err
		}
		if len(f.Content) > 1<<20 {
			return r, fmt.Errorf("file %s too large", f.Path)
		}
	}
	if s.Git != nil {
		if !repoRe.MatchString(s.Git.Repo) || strings.HasPrefix(s.Git.Repo, "-") {
			return r, errors.New("invalid git repository address")
		}
		if !refRe.MatchString(s.Git.Ref) || strings.HasPrefix(s.Git.Ref, "-") || strings.Contains(s.Git.Ref, "..") {
			return r, errors.New("invalid git reference")
		}
		if s.Git.SSHKey != "" {
			if strings.HasPrefix(s.Git.Repo, "https://") {
				return r, errors.New("deploy key with an https address")
			}
			if len(s.Git.SSHKey) > 16384 || !strings.HasPrefix(strings.TrimSpace(s.Git.SSHKey), "-----BEGIN OPENSSH PRIVATE KEY-----") {
				return r, errors.New("invalid deploy key")
			}
			if len(s.Git.KnownHosts) > 16384 || strings.TrimSpace(s.Git.KnownHosts) == "" || strings.ContainsAny(s.Git.KnownHosts, "\x00\r") {
				return r, errors.New("invalid known hosts")
			}
		}
	}
	for _, cmd := range []string{s.ReleaseCommand, s.PostDeployCommand} {
		if err := validDeployCommand(cmd); err != nil {
			return r, err
		}
	}
	if len(s.Registries) > 10 {
		return r, errors.New("too many registries")
	}
	for _, reg := range s.Registries {
		if err := reg.validate(); err != nil {
			return r, err
		}
	}
	if len(s.Env) > 500 {
		return r, errors.New("too many variables")
	}
	for k, v := range s.Env {
		if !envKeyRe.MatchString(k) {
			return r, fmt.Errorf("invalid variable name %q", k)
		}
		if !noControl(v) {
			return r, fmt.Errorf("variable %s: multi-line values are not supported", k)
		}
	}
	if len(s.Domains) > 100 {
		return r, errors.New("too many domains")
	}
	for _, d := range s.Domains {
		v, err := checkDomain(c, d)
		if err != nil {
			return r, err
		}
		r.Domains = append(r.Domains, v)
	}
	if r.CPU <= 0 {
		r.CPU = 1
	}
	if r.CPU < 0.05 || r.CPU > 64 {
		return r, errors.New("invalid CPU limit")
	}
	if r.MemoryMb == 0 {
		r.MemoryMb = 512
	}
	if r.MemoryMb < 32 || r.MemoryMb > 262144 {
		return r, errors.New("invalid memory limit")
	}
	if r.Port == 0 {
		r.Port = 8080
	}
	if r.Port < 1 || r.Port > 65535 {
		return r, errors.New("invalid port")
	}
	if r.VolumePath == "" {
		r.VolumePath = webRoot
	}
	if !mountRe.MatchString(r.VolumePath) || path.Clean(r.VolumePath) != r.VolumePath || r.VolumePath == "/" || strings.Contains(r.VolumePath, "..") {
		return r, errors.New("invalid volume path")
	}
	if r.HealthPath == "" {
		r.HealthPath = "/"
	}
	if !healthRe.MatchString(r.HealthPath) {
		return r, errors.New("invalid health check path")
	}
	if !tagRe.MatchString(r.RuntimeTag) {
		return r, errors.New("invalid runtime tag")
	}
	mw, err := checkMiddlewares(slug, s.Middlewares)
	if err != nil {
		return r, err
	}
	r.Middlewares = mw
	return r, nil
}

// checkMiddlewares only lets through the environment's own middlewares (traefik.http.middlewares.navirack-<slug>-*)
// and the shared firewall: a label can never declare a router or a service, so a site cannot capture
// another site's domain through its web rules.
func checkMiddlewares(slug string, m middlewares) (middlewares, error) {
	out := middlewares{Labels: map[string]string{}, Chain: []string{}, BlockSensitive: m.BlockSensitive}
	mt, err := checkMaintenance(m.Maintenance)
	if err != nil {
		return out, err
	}
	out.Maintenance = mt
	if out.Relay, err = checkRelay(m.Relay); err != nil {
		return out, err
	}
	if out.RelayFrom, err = checkRelayFrom(m.RelayFrom); err != nil {
		return out, err
	}
	prefix := "traefik.http.middlewares.navirack-" + slug + "-"
	for k, v := range m.Labels {
		if !strings.HasPrefix(k, prefix) || !mwKeyTail.MatchString(strings.TrimPrefix(k, prefix)) {
			return out, fmt.Errorf("label %q refused: only the environment's own middlewares are allowed", k)
		}
		if !noControl(v) || len(v) > 8000 {
			return out, fmt.Errorf("label %q: invalid value", k)
		}
		out.Labels[k] = v
	}
	for _, c := range m.Chain {
		if c == wafMiddleware {
			out.Chain = append(out.Chain, c)
			continue
		}
		if !strings.HasPrefix(c, "navirack-"+slug+"-") || !mwNameTail.MatchString(strings.TrimPrefix(c, "navirack-"+slug+"-")) {
			return out, fmt.Errorf("middleware %q refused", c)
		}
		out.Chain = append(out.Chain, c)
	}
	return out, nil
}

// contextPath maps a spec file to its place in the build context: a relative path is written as is
// (e.g. navirack/nginx.conf, read by the pack's Dockerfile), an absolute path goes under navirack/files/ and is
// copied to that path in the image.
func contextPath(p string) (string, error) {
	if p == "" || len(p) > 300 || !noControl(p) || strings.ContainsAny(p, " \t\\\"'`$") {
		return "", fmt.Errorf("invalid file path %q", p)
	}
	clean := path.Clean(p)
	if strings.HasPrefix(p, "/") {
		if clean == "/" {
			return "", fmt.Errorf("invalid file path %q", p)
		}
		return "navirack/files" + clean, nil
	}
	if clean == "." || strings.HasPrefix(clean, "..") || clean == "Dockerfile.navirack" {
		return "", fmt.Errorf("invalid file path %q", p)
	}
	return clean, nil
}

// ---------------------------------------------------------------------------------------------
// Pure builders (unit-tested without a Docker daemon).

var projectDockerfileRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]*(/[A-Za-z0-9._-]+){0,9}$`)

// projectDockerfilePath checks the repository path of a project's Dockerfile: relative, inside the repository.
func projectDockerfilePath(p string) (string, error) {
	clean := path.Clean(p)
	if len(p) > 200 || !projectDockerfileRe.MatchString(p) || clean != p || strings.HasPrefix(clean, "..") || strings.Contains(clean, "/../") || clean == "Dockerfile.navirack" {
		return "", fmt.Errorf("invalid project Dockerfile path %q", p)
	}
	return clean, nil
}

// readProjectDockerfile reads the project's Dockerfile from the build context: a regular file (never a link
// that could point outside the repository), at most 1 MiB.
// siteImageRef: a reference to the images the server builds for its sites (current or former name). The build runs on the
// host's Docker, which finds local images first: a Dockerfile written by one customer (inline, project or image mode) could
// otherwise start FROM, or copy files out of, another customer's built site, with its code.
var siteImageRef = regexp.MustCompile(`(?im)^[^#\n]*(?:^|[\s=])(` + regexp.QuoteMeta(strings.TrimSuffix(imageRepo, "/")) + `|` + regexp.QuoteMeta(strings.TrimSuffix(legacyImageRepo, "/")) + `)/`)

func checkNoSiteImage(dockerfile string) error {
	if siteImageRef.MatchString(dockerfile) {
		return errors.New("the Dockerfile refers to a site image of this server: not allowed")
	}
	return nil
}

// syntaxDirectiveRe: a BuildKit parser directive naming the frontend ("# syntax=…", any case and spacing).
var syntaxDirectiveRe = regexp.MustCompile(`(?i)^#\s*syntax\s*=\s*(\S*)`)

// allowedFrontendRe: Docker's own Dockerfile frontend, any version or digest.
var allowedFrontendRe = regexp.MustCompile(`^(docker\.io/)?docker/dockerfile(:[A-Za-z0-9._-]+)?(@sha256:[a-f0-9]{64})?$`)

// checkFrontend refuses a "# syntax=" directive naming another frontend than Docker's: the frontend is an image
// that BuildKit runs to read the Dockerfile, so a customer's directive would run any code it likes inside the
// server's builder, with access to the build's context and the builder's network, outside the Dockerfile's own steps.
// BuildKit reads directives in the comments at the top of the file, before the first instruction.
func checkFrontend(dockerfile string) error {
	for _, l := range strings.Split(strings.TrimPrefix(dockerfile, "\ufeff"), "\n") {
		l = strings.TrimSpace(l)
		if l == "" {
			continue
		}
		if !strings.HasPrefix(l, "#") {
			break
		}
		if m := syntaxDirectiveRe.FindStringSubmatch(l); m != nil && !allowedFrontendRe.MatchString(m[1]) {
			return fmt.Errorf("the Dockerfile asks for another build frontend (# syntax=%s): only docker/dockerfile is allowed", m[1])
		}
	}
	return nil
}

func readProjectDockerfile(dir, p string) (string, error) {
	rel, err := projectDockerfilePath(p)
	if err != nil {
		return "", err
	}
	full := filepath.Join(dir, filepath.FromSlash(rel))
	if !strings.HasPrefix(full, dir+string(os.PathSeparator)) {
		return "", fmt.Errorf("invalid project Dockerfile path %q", p)
	}
	// Every parent folder must be a real folder too (a linked folder could lead outside the repository).
	for cur := filepath.Dir(full); cur != dir && strings.HasPrefix(cur, dir); cur = filepath.Dir(cur) {
		if fi, err := os.Lstat(cur); err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return "", fmt.Errorf("Dockerfile %s not found in the repository", rel)
		}
	}
	fi, err := os.Lstat(full)
	if err != nil || !fi.Mode().IsRegular() {
		return "", fmt.Errorf("Dockerfile %s not found in the repository", rel)
	}
	if fi.Size() > 1<<20 {
		return "", errors.New("Dockerfile too large")
	}
	b, err := os.ReadFile(full)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(string(b)) == "" {
		return "", errors.New("empty Dockerfile")
	}
	return string(b), nil
}

func containerName(slug string) string     { return "navirack-" + slug }
func privateNetwork(slug string) string    { return "navirack_net_" + slug }
func dbContainer(slug, kind string) string { return "navirackdb-" + kind + "-" + slug }
func dbVolume(slug, kind string) string    { return "navirackdb_" + kind + "_" + slug }

func hostRule(domains []string) string {
	parts := make([]string, 0, len(domains))
	for _, d := range domains {
		parts = append(parts, "Host(`"+d+"`)")
	}
	return strings.Join(parts, " || ")
}

// blankComposeLabels: an image made with docker compose carries the project it was made for. Compose finds its containers
// by these labels: left as they are, a container could pass for a service of the panel's own project.
func blankComposeLabels(l map[string]string) {
	for _, k := range []string{"project", "service", "oneoff", "config-hash", "container-number", "project.config_files", "project.working_dir"} {
		l["com.docker.compose."+k] = ""
	}
}

// siteLabels returns every label of a site container: ownership, then Traefik routing (one HTTP and
// one HTTPS router per environment, the web-rule middlewares in order, the shared firewall first).
func siteLabels(c EngineConfig, slug string, r runSpec) map[string]string {
	l := map[string]string{
		labelManaged: "true", labelEnv: slug, labelRole: "site", "managed-by": "navirack",
	}
	blankComposeLabels(l)
	if r.RuntimeTag != "" {
		l["navirack.runtime"] = r.RuntimeTag
	}
	if c.ProxyMode == "coolify" {
		l[labelCoolifyManaged] = "false"
	}
	if r.SleepAfterMin > 0 {
		l["navirack.sleep-after-min"] = strconv.Itoa(r.SleepAfterMin) // recorded only: no automatic sleep yet
	}
	var public []string // .localhost names (development) get no certificate
	for _, d := range r.Domains {
		if !strings.HasSuffix(d, ".localhost") {
			public = append(public, d)
		}
	}
	if len(r.Domains) == 0 || c.ProxyMode == "none" {
		l["traefik.enable"] = "false"
		return l
	}
	svc := "navirack-" + slug
	l["traefik.enable"] = "true"
	l["traefik.docker.network"] = c.routerNetwork()
	l["traefik.http.services."+svc+".loadbalancer.server.port"] = strconv.Itoa(r.Port)
	if c.fileRoutes() {
		// Routers and middlewares live in the proxy's file (routes.go); the idle router only prevents
		// Traefik's default router, which would skip the middlewares.
		l["traefik.http.routers."+svc+"-idle.rule"] = idleRule
		l["traefik.http.routers."+svc+"-idle.entrypoints"] = c.EntryHTTP
		l["traefik.http.routers."+svc+"-idle.service"] = svc
		return l
	}
	for k, v := range r.Middlewares.Labels {
		l[k] = v
	}
	chain := func(withRedirect bool) string {
		var out []string
		for _, m := range r.Middlewares.Chain {
			if !withRedirect && m == "navirack-"+slug+"-https" {
				continue
			}
			out = append(out, m)
		}
		return strings.Join(append(out, svc+"-retry"), ",")
	}
	// No compression here (Navirack's own proxy has it, routes.go): Coolify's proxy may still be Traefik v2, which does
	// not know includedcontenttypes and ignores a container altogether when one of its labels is unknown.
	l["traefik.http.middlewares."+svc+"-retry.retry.attempts"] = retryAttempts
	l["traefik.http.middlewares."+svc+"-retry.retry.initialinterval"] = retryInterval
	// HTTP router: every domain; the https-redirect middleware only applies when an HTTPS router exists.
	httpR := "traefik.http.routers." + svc + "-http."
	l[httpR+"rule"] = hostRule(r.Domains)
	l[httpR+"entrypoints"] = c.EntryHTTP
	l[httpR+"service"] = svc
	l[httpR+"middlewares"] = chain(len(public) > 0)
	if len(public) > 0 {
		httpsR := "traefik.http.routers." + svc + "-https."
		l[httpsR+"rule"] = hostRule(public)
		l[httpsR+"entrypoints"] = c.EntryHTTPS
		l[httpsR+"service"] = svc
		l[httpsR+"tls"] = "true"
		l[httpsR+"tls.certresolver"] = c.CertResolver
		l[httpsR+"middlewares"] = chain(false)
	}
	if r.Middlewares.BlockSensitive {
		deny := svc + "-sensitive-deny"
		l["traefik.http.middlewares."+deny+".ipallowlist.sourcerange"] = denyAllRange
		for _, x := range []struct{ name, entry, rule string }{{"http", c.EntryHTTP, hostRule(r.Domains)}, {"https", c.EntryHTTPS, hostRule(public)}} {
			if x.name == "https" && len(public) == 0 {
				continue
			}
			p := "traefik.http.routers." + deny + "-" + x.name + "."
			l[p+"rule"] = sensitiveRule(x.rule)
			l[p+"priority"] = sensitivePriority
			l[p+"entrypoints"] = x.entry
			l[p+"service"] = svc
			l[p+"middlewares"] = deny
			if x.name == "https" {
				l[p+"tls"] = "true"
				l[p+"tls.certresolver"] = c.CertResolver
			}
		}
	}
	return l
}

// keyValueFile renders KEY=value lines in a stable order (docker --env-file / --label-file).
func keyValueFile(m map[string]string) []byte {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b bytes.Buffer
	for _, k := range keys {
		b.WriteString(k + "=" + m[k] + "\n")
	}
	return b.Bytes()
}

// rootCaps: what an image that starts as root needs to drop to its own user (nginx, postgres…).
// Images that declare an unprivileged USER (every Navirack pack) get no capability at all.
var rootCaps = []string{"CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"}

func capArgs(rootUser bool) []string {
	args := []string{"--cap-drop", "ALL"}
	if rootUser {
		for _, c := range rootCaps {
			args = append(args, "--cap-add", c)
		}
	}
	return append(args, "--security-opt", "no-new-privileges")
}

// cpuPeriodUs: the window over which a container's CPU allowance is counted. "--cpus" counts it over 100 ms: with half a
// core, a page needing 100 ms of CPU ran for 50 ms, was frozen for 50 ms, and so on, on an otherwise idle server. Over
// 500 ms the average limit is the same, but a page view runs at full speed.
const cpuPeriodUs = 500_000

// sitePids: processes and threads a site may have, against fork bombs; it follows its memory so that a large plan can
// really run the PHP processes it pays for.
func sitePids(memMb int) int { return max(512, memMb/4) }

func limitArgs(cpu float64, memMb, pids int) []string {
	m := strconv.Itoa(memMb) + "m"
	quota := strconv.FormatInt(int64(math.Round(cpu*cpuPeriodUs)), 10)
	return []string{"--cpu-period", strconv.Itoa(cpuPeriodUs), "--cpu-quota", quota, "--memory", m, "--memory-swap", m, "--pids-limit", strconv.Itoa(pids)}
}

// siteCreateArgs: `docker create` of a site container. No port published (the proxy reaches it on
// the network), no Docker socket, no privilege, logs capped, restarted unless stopped from the panel.
func siteCreateArgs(c EngineConfig, slug, name, image, volume, envFile, labelFile string, r runSpec, rootUser bool) []string {
	args := []string{"create", "--name", name, "--label-file", labelFile, "--env-file", envFile,
		"--restart", "unless-stopped", "--stop-timeout", "20",
		// The agent checks the site itself. With a check of the image's own, the proxy leaves the container out until its
		// first result, 30 s by default: the site would be offline after each deployment and each restart.
		"--no-healthcheck",
		"--log-opt", "max-size=10m", "--log-opt", "max-file=3",
		"--mount", "type=volume,src=" + volume + ",dst=" + r.VolumePath,
		"--network", privateNetwork(slug), "--network-alias", "site"}
	args = append(args, dnsArgs(c.DNS)...)
	args = append(args, limitArgs(r.CPU, r.MemoryMb, sitePids(r.MemoryMb))...)
	args = append(args, capArgs(rootUser)...)
	return append(args, image)
}

// extraNetworks: networks joined after creation (proxy side). The edge network is always joined (it
// also reaches the shared MariaDB); Coolify's network only in interconnection mode.
func extraNetworks(c EngineConfig) []string {
	n := []string{c.EdgeNetwork}
	if c.ProxyMode == "coolify" && c.CoolifyNetwork != c.EdgeNetwork {
		n = append(n, c.CoolifyNetwork)
	}
	return n
}

// buildArgs: the image build. Run through the low-priority Background wrapper (nice/ionice); with a
// dedicated builder (AGENT_BUILDER), the build steps also run in that builder's low CPU weight.
func buildArgs(c EngineConfig, slug, image, dir string) (string, []string) {
	common := []string{"--progress=plain", "-f", filepath.Join(dir, "Dockerfile.navirack"), "-t", image,
		"--label", labelManaged + "=true", "--label", labelEnv + "=" + slug}
	if c.ProxyMode == "coolify" {
		common = append(common, "--label", labelCoolifyManaged+"=true")
	}
	common = append(common, dir)
	if c.Builder != "" {
		return "docker", append([]string{"buildx", "build", "--builder", c.Builder, "--load"}, common...)
	}
	return "docker", append([]string{"build"}, common...)
}

// gitFetchArgs: shallow fetch of one reference (branch, tag or commit), without storing the address
// (it may carry a token) in the repository configuration.
func gitFetchArgs(dir, repo, ref string, hardening []string) [][]string {
	// hardening (http.followRedirects=false, and for https the pinned address) goes on the fetch, the
	// only command that reaches the network, so git cannot be redirected or re-resolved to a private host.
	fetch := append([]string{"-C", dir, "-c", "protocol.file.allow=never"}, hardening...)
	fetch = append(fetch, "fetch", "-q", "--depth", "1", "--", repo, ref)
	return [][]string{
		{"-C", dir, "init", "-q"},
		fetch,
		{"-C", dir, "checkout", "-q", "FETCH_HEAD"},
	}
}

// redisScript writes the password into a private file inside the container, so that it never
// appears in a process command line, then starts the server as its own user (the image's entrypoint
// drops root).
const redisScript = `umask 077; s=valkey-server; command -v valkey-server >/dev/null 2>&1 || s=redis-server; ` +
	`u=valkey; id valkey >/dev/null 2>&1 || u=redis; printf 'requirepass "%s"\nappendonly yes\nmaxmemory %s\nmaxmemory-policy allkeys-lru\n' "$REDIS_PASSWORD" "$NAVIRACK_MAXMEMORY" > /tmp/navirack.conf; ` +
	`chown "$u" /tmp/navirack.conf; unset REDIS_PASSWORD; exec docker-entrypoint.sh "$s" /tmp/navirack.conf`

func dbRunArgs(c EngineConfig, slug, kind string, memMb int, envFile string) []string {
	name := dbContainer(slug, kind)
	args := []string{"run", "-d", "--name", name,
		"--label", labelManaged + "=true", "--label", labelEnv + "=" + slug, "--label", labelRole + "=db", "--label", "navirack.db=" + kind, "--label", "managed-by=navirack",
		"--env-file", envFile, "--restart", "unless-stopped", "--stop-timeout", "30",
		"--log-opt", "max-size=5m", "--log-opt", "max-file=2",
		"--network", privateNetwork(slug), "--network-alias", name}
	args = append(args, limitArgs(max(0.5, float64(memMb)/1024), memMb, 256)...)
	args = append(args, capArgs(true)...)
	if kind == "redis" {
		return append(args, "--mount", "type=volume,src="+dbVolume(slug, kind)+",dst=/data", c.RedisImage, "sh", "-c", redisScript)
	}
	return append(args, "--mount", "type=volume,src="+dbVolume(slug, kind)+",dst=/var/lib/postgresql/data", c.PostgresImage)
}

// ---------------------------------------------------------------------------------------------
// Jobs (builds and rollbacks run in the background; the panel polls them).

type job struct {
	mu            sync.Mutex
	ID            string `json:"id"`
	Slug          string `json:"slug"`
	Status        string `json:"status"` // queued, running, succeeded, failed, cancelled
	Logs          []string
	CommitSha     string `json:"commitSha,omitempty"`
	CommitMessage string `json:"commitMessage,omitempty"`
	Image         string `json:"image"`
	cancel        chan struct{}
	cancelOnce    sync.Once
	truncated     bool
	tail          []string // last lines after truncation, added to the log when the job ends
	dropped       int
	created       int64 // UnixNano: live route changes after it win over the deployment's own (see swap)
}

type jobView struct {
	Status        string   `json:"status"`
	Logs          []string `json:"logs"`
	CommitSha     string   `json:"commitSha,omitempty"`
	CommitMessage string   `json:"commitMessage,omitempty"`
	Image         string   `json:"image"`
}

func (j *job) log(format string, args ...interface{}) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.appendLocked(fmt.Sprintf(format, args...))
}

func (j *job) appendLocked(line string) {
	if !j.truncated && len(j.Logs) >= maxJobLines {
		j.Logs = append(j.Logs, "… (journal tronqué : la fin s'affichera à l'issue de l'opération)")
		j.truncated = true
	}
	if j.truncated {
		j.dropped++
		j.tail = append(j.tail, line)
		if len(j.tail) > maxTailLines {
			j.tail = j.tail[1:]
		}
		return
	}
	j.Logs = append(j.Logs, line)
}

// flushTailLocked appends the last lines of a truncated log once the job is over.
func (j *job) flushTailLocked() {
	if !j.truncated || len(j.tail) == 0 {
		return
	}
	if omitted := j.dropped - len(j.tail); omitted > 0 {
		j.Logs = append(j.Logs, fmt.Sprintf("… %d lignes omises ; dernières lignes :", omitted))
	}
	j.Logs = append(j.Logs, j.tail...)
	j.tail = nil
}

func (j *job) view() jobView {
	j.mu.Lock()
	defer j.mu.Unlock()
	return jobView{Status: j.Status, Logs: append([]string{}, j.Logs...), CommitSha: j.CommitSha, CommitMessage: j.CommitMessage, Image: j.Image}
}

func (j *job) cancelled() bool {
	select {
	case <-j.cancel:
		return true
	default:
		return false
	}
}

// lineWriter streams a command's output into the job log, line by line, masking URL credentials.
type lineWriter struct {
	j   *job
	buf []byte
}

var urlCred = regexp.MustCompile(`(https?://)[^/@\s]+@`)

func (w *lineWriter) Write(p []byte) (int, error) {
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexAny(w.buf, "\n\r")
		if i < 0 {
			break
		}
		if line := strings.TrimSpace(string(w.buf[:i])); line != "" {
			w.j.log("%s", urlCred.ReplaceAllString(line, "$1•••@"))
		}
		w.buf = w.buf[i+1:]
	}
	return len(p), nil
}

func (w *lineWriter) Flush() {
	if line := strings.TrimSpace(string(w.buf)); line != "" {
		w.j.log("%s", urlCred.ReplaceAllString(line, "$1•••@"))
	}
	w.buf = nil
}

type engineState struct {
	mu       sync.Mutex
	routesMu sync.Mutex // route files and spec.json: live route changes against the end of a swap
	jobs     map[string]*job
	slot     chan struct{} // one build at a time on this server: the sites keep the machine
	svcSlot  chan struct{} // one service installation at a time, beside the builds: a long download holds back no site
	probe    func(url, host string) (int, error)
	sleep    func(time.Duration)
}

func (a *Agent) engine() *engineState {
	a.engOnce.Do(func() {
		a.eng = &engineState{jobs: map[string]*job{}, slot: make(chan struct{}, 1), svcSlot: make(chan struct{}, 1), probe: httpProbe, sleep: time.Sleep}
	})
	return a.eng
}

func (a *Agent) ecfg() EngineConfig {
	c := a.cfg.Engine.withDefaults()
	if c.RoutesDir == "" {
		c.RoutesDir = filepath.Join(a.cfg.DataDir, "proxy", "dynamic") // mounted in navirack-proxy by install.sh
	}
	a.adoptLegacyEngine(&c)
	c.DNS = a.resolver().siteDNS()
	return c
}

func httpProbe(url, host string) (int, error) {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return 0, err
	}
	if host != "" {
		req.Host = host
	}
	cl := &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := cl.Do(req)
	if err != nil {
		return 0, err
	}
	io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	res.Body.Close()
	return res.StatusCode, nil
}

func newJobID() string {
	b := make([]byte, 3)
	_, _ = rand.Read(b)
	return fmt.Sprintf("j%010d-%s", time.Now().Unix(), hex.EncodeToString(b))
}

func (a *Agent) engineDir(slug string) string { return filepath.Join(a.cfg.DataDir, "engine", slug) }

func (a *Agent) saveJob(j *job) {
	v := j.view()
	dir := filepath.Join(a.engineDir(j.Slug), "jobs")
	if os.MkdirAll(dir, 0o700) != nil {
		return
	}
	b, _ := json.Marshal(v)
	_ = os.WriteFile(filepath.Join(dir, j.ID+".json"), b, 0o600)
}

func (a *Agent) setStatus(j *job, s string) {
	j.mu.Lock()
	j.Status = s
	if s != "queued" && s != "running" {
		j.flushTailLocked()
	}
	j.mu.Unlock()
	a.saveJob(j)
}

type deployResult struct {
	JobID     string `json:"jobId"`
	Container string `json:"container"`
	Image     string `json:"image"`
}

func (a *Agent) startJob(slug, id, image string, work func(j *job) error) deployResult {
	return a.startJobOn(a.engine().slot, slug, id, image, work)
}

// startJobOn runs the work in the background once the slot is free.
func (a *Agent) startJobOn(slot chan struct{}, slug, id, image string, work func(j *job) error) deployResult {
	j := &job{ID: id, Slug: slug, Status: "queued", Image: image, cancel: make(chan struct{}), created: time.Now().UnixNano()}
	e := a.engine()
	e.mu.Lock()
	e.jobs[id] = j
	e.mu.Unlock()
	a.saveJob(j)
	go func() {
		select {
		case slot <- struct{}{}:
		case <-j.cancel:
			a.setStatus(j, "cancelled")
			return
		}
		defer func() { <-slot }()
		a.setStatus(j, "running")
		err := work(j)
		switch {
		case j.cancelled():
			j.log("Annulé.")
			a.setStatus(j, "cancelled")
		case err != nil:
			j.log("ERREUR : %v", err)
			a.setStatus(j, "failed")
		default:
			a.setStatus(j, "succeeded")
		}
	}()
	return deployResult{JobID: id, Container: containerName(slug), Image: image}
}

// engineDeploy validates the specification, then builds and swaps the site container in the background.
func (a *Agent) engineDeploy(slug string, s engineSpec) (deployResult, error) {
	if err := checkSlug(slug); err != nil {
		return deployResult{}, err
	}
	r, err := s.validate(a.ecfg(), slug, a.cfg.WebRoot)
	if err != nil {
		return deployResult{}, err
	}
	if err := a.refuseForeign(slug, containerName(slug)); err != nil {
		return deployResult{}, err
	}
	id := newJobID()
	image := imageRepo + slug + ":" + id
	r.Image = image
	return a.startJob(slug, id, image, func(j *job) error {
		dir, err := os.MkdirTemp(a.engineDirMust(slug), "build-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(dir)
		if err := a.prepareContext(j, dir, s); err != nil {
			return err
		}
		if j.cancelled() {
			return nil
		}
		j.log("Construction de l'image %s (priorité basse)…", image)
		name, args := buildArgs(a.ecfg(), slug, image, dir)
		regEnv, regCleanup, err := registryEnv(s.Registries)
		if err != nil {
			return err
		}
		defer regCleanup()
		lw := &lineWriter{j: j}
		res, err := a.run.Run(Cmd{Name: name, Args: args, Env: regEnv, Stdout: lw, Stderr: lw, Timeout: 45 * time.Minute, Background: true, Cancel: j.cancel})
		lw.Flush()
		if err != nil {
			return err
		}
		if j.cancelled() {
			return nil
		}
		if res.ExitCode != 0 {
			return fmt.Errorf("la construction a échoué (code %d)", res.ExitCode)
		}
		envFile := filepath.Join(a.engineDirMust(slug), "env")
		former, readErr := os.ReadFile(envFile)
		if err := a.writeEnv(slug, s.Env); err != nil {
			return err
		}
		err = a.swap(j, slug, r)
		if (err != nil || j.cancelled()) && readErr == nil {
			// A rollback reads this file: the variables of a version that never served must not stay there.
			_ = writePrivate(envFile, former)
		}
		if err != nil {
			// A version that never served does not take the place of one kept for a rollback.
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"image", "rm", image}, Timeout: 2 * time.Minute, Background: true})
		}
		return err
	}), nil
}

func (a *Agent) engineDirMust(slug string) string {
	d := a.engineDir(slug)
	_ = os.MkdirAll(d, 0o700)
	_ = os.Chmod(d, 0o700)
	return d
}

// prepareContext fills the build context: source (git), Dockerfile.navirack and the spec files.
func (a *Agent) prepareContext(j *job, dir string, s engineSpec) error {
	df := s.Dockerfile
	if s.Git != nil {
		j.log("Récupération du code (%s @ %s)…", urlCred.ReplaceAllString(s.Git.Repo, "$1•••@"), s.Git.Ref)
		gitEnv, cleanup, err := gitSSHEnv(s.Git)
		if err != nil {
			return err
		}
		defer cleanup()
		// SSRF guard: a client picks the repository address; refuse private, loopback and link-local
		// targets (unless an administrator re-permitted the range in AGENT_SSRF_ALLOW). The verified
		// addresses are pinned on the fetch and redirect-following is disabled, so git cannot be steered
		// to a private host by a redirect or by re-resolving the name (rebinding) — see gitHTTPSHardening.
		host, herr := gitRepoHost(s.Git.Repo)
		if herr != nil {
			return herr
		}
		ips, herr := resolveAllowedHost(host)
		if herr != nil {
			return herr
		}
		// GIT_LFS_SKIP_SMUDGE: without it, checkout runs the git-lfs smudge filter, which fetches the
		// URL in the client-controlled .lfsconfig with no SSRF guard. We do not need LFS blobs to build.
		gitEnv = append(gitEnv, "GIT_LFS_SKIP_SMUDGE=1")
		// git connects only through the agent's guarded dialer (gitguard.go): the address is checked on the
		// connection git really makes, so a name resolved again to a private address (rebinding) is refused,
		// whatever the git version, over https and ssh alike.
		guardFlags, guardEnv, closeGuard, gerr := gitTransportGuard(s.Git.Repo, ips)
		if gerr != nil {
			return gerr
		}
		defer closeGuard()
		gitEnv = append(gitEnv, guardEnv...)
		for _, args := range gitFetchArgs(dir, s.Git.Repo, s.Git.Ref, guardFlags) {
			lw := &lineWriter{j: j}
			res, err := a.run.Run(Cmd{Name: "git", Args: args, Env: gitEnv,
				Stdout: lw, Stderr: lw, Timeout: 10 * time.Minute, Background: true, Cancel: j.cancel})
			lw.Flush()
			if err != nil {
				return err
			}
			if res.ExitCode != 0 {
				op := args[2] // name the git subcommand (init/fetch/checkout), skipping -c hardening flags
				for _, t := range args {
					if t == "init" || t == "fetch" || t == "checkout" {
						op = t
						break
					}
				}
				return fmt.Errorf("git %s : code %d (adresse, référence ou accès au dépôt)", op, res.ExitCode)
			}
		}
		if out, err := a.must(Cmd{Name: "git", Args: []string{"-C", dir, "log", "-1", "--format=%H%n%s"}, Timeout: 30 * time.Second}); err == nil {
			parts := strings.SplitN(strings.TrimSpace(string(out)), "\n", 2)
			j.mu.Lock()
			j.CommitSha = parts[0]
			if len(parts) > 1 {
				j.CommitMessage = parts[1]
			}
			j.mu.Unlock()
		}
		_ = os.RemoveAll(filepath.Join(dir, ".git"))
	}
	if s.ProjectDockerfile != "" {
		own, err := readProjectDockerfile(dir, s.ProjectDockerfile)
		if err != nil {
			return err
		}
		j.log("Building with the project Dockerfile (%s)", s.ProjectDockerfile)
		df = own
	}
	if err := os.MkdirAll(filepath.Join(dir, "navirack"), 0o755); err != nil {
		return err
	}
	var copies []string
	for _, f := range s.Files {
		rel, _ := contextPath(f.Path)
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if !strings.HasPrefix(full, dir+string(os.PathSeparator)) {
			return fmt.Errorf("invalid file path %q", f.Path)
		}
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(full, []byte(f.Content), 0o644); err != nil {
			return err
		}
		if strings.HasPrefix(f.Path, "/") {
			copies = append(copies, "COPY "+rel+" "+path.Clean(f.Path))
		}
	}
	if len(copies) > 0 {
		df = strings.TrimRight(df, "\n") + "\n# Files generated by Navirack (per-environment configuration)\n" + strings.Join(copies, "\n") + "\n"
	}
	if err := checkNoSiteImage(df); err != nil {
		return err
	}
	if err := checkFrontend(df); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "Dockerfile.navirack"), []byte(df), 0o644)
}

func (a *Agent) writeEnv(slug string, env map[string]string) error {
	return writePrivate(filepath.Join(a.engineDirMust(slug), "env"), keyValueFile(env))
}

func writePrivate(file string, data []byte) error {
	tmp := file + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	return os.Rename(tmp, file)
}

// containerState: exists, carries navirack.managed=true for this environment, and its state.
type ctrState struct {
	Exists, Managed bool
	Env, Status     string
	Health          string // starting, healthy, unhealthy; empty when the image has no check of its own
	Restarts        int
}

func (a *Agent) inspectContainer(name string) (ctrState, error) {
	return a.inspectLabelled(name, labelManaged, labelEnv)
}

// inspectLabelled reads the ownership of a container under the given label names (the current ones, or the
// former ones of a site created before the rename, see rename.go).
func (a *Agent) inspectLabelled(name, managedKey, envKey string) (ctrState, error) {
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"inspect", "-f",
		`{{index .Config.Labels "` + managedKey + `"}}|{{index .Config.Labels "` + envKey + `"}}|{{.State.Status}}|{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}`, name}, Timeout: 20 * time.Second})
	if err != nil {
		return ctrState{}, err
	}
	if r.ExitCode != 0 {
		return ctrState{}, nil // no such container
	}
	f := strings.Split(strings.TrimSpace(string(r.Stdout)), "|")
	for len(f) < 5 {
		f = append(f, "")
	}
	n, _ := strconv.Atoi(f[3])
	return ctrState{Exists: true, Managed: f[0] == "true", Env: f[1], Status: f[2], Restarts: n, Health: f[4]}, nil
}

// refuseForeign is the agent-side isolation guard: a container with this name that Navirack did not
// create (no navirack.managed=true, or another environment) is never touched.
func (a *Agent) refuseForeign(slug, name string) error {
	st, err := a.inspectContainer(name)
	if err != nil {
		return err
	}
	if st.Exists && (!st.Managed || st.Env != slug) {
		return fmt.Errorf("isolation: container %s was not created by Navirack for %s, it is left untouched", name, slug)
	}
	return nil
}

// databaseAlias is the stable address of a site's database (high-availability groundwork, ADR 0002). The shared
// MariaDB answers to it on each environment's private network; later, the address can point to a proxy that follows
// the primary database, and the site never changes its DB_HOST. Until every agent sets the alias, the panel keeps
// giving sites the former address ("mariadb" on the edge network), which keeps working beside it.
const databaseAlias = "db.svc.internal"

// attachDatabaseAlias connects the shared MariaDB to the environment's private network under databaseAlias. A new
// connection is added (an existing one is left as is), so no running site loses its database.
func (a *Agent) attachDatabaseAlias(slug string) {
	if a.cfg.MariaDB == "" || !a.exists("container", a.cfg.MariaDB) {
		return
	}
	a.connect(privateNetwork(slug), a.cfg.MariaDB, databaseAlias)
}

// detachDatabaseAlias removes that connection, which would otherwise keep the private network from being removed.
func (a *Agent) detachDatabaseAlias(slug string) {
	if a.cfg.MariaDB == "" {
		return
	}
	_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"network", "disconnect", "-f", privateNetwork(slug), a.cfg.MariaDB}, Timeout: 30 * time.Second})
}

func (a *Agent) ensureNetwork(name, slug string, mustExist bool) error {
	if r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"network", "inspect", "-f", "{{.Name}}", name}, Timeout: 20 * time.Second}); err == nil && r.ExitCode == 0 {
		return nil
	}
	if mustExist {
		return fmt.Errorf("network %s not found (is the proxy running?)", name)
	}
	args := []string{"network", "create", "--label", labelManaged + "=true"}
	if slug != "" {
		args = append(args, "--label", labelEnv+"="+slug)
	}
	_, err := a.must(Cmd{Name: "docker", Args: append(args, name), Timeout: 30 * time.Second})
	return err
}

func (a *Agent) ensureVolume(name, slug string) error {
	_, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "create", "--label", labelManaged + "=true", "--label", labelEnv + "=" + slug, name}, Timeout: 30 * time.Second})
	return err
}

func (a *Agent) imageRunsAsRoot(image string) bool {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"image", "inspect", "-f", "{{.Config.User}}", image}, Timeout: 20 * time.Second})
	if err != nil {
		return true
	}
	u := strings.TrimSpace(string(out))
	return u == "" || u == "root" || u == "0" || strings.HasPrefix(u, "0:") || strings.HasPrefix(u, "root:")
}

// reservedLabels: a container also carries the labels of its image, which a project with its own Dockerfile
// writes. Traefik would obey them (any domain, the panel's included), and Navirack and Coolify would take the container
// for another one of theirs. Only the labels put by the build itself are accepted (see buildArgs).
func (a *Agent) reservedLabels(slug, image string) ([]string, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"image", "inspect", "-f", "{{json .Config.Labels}}", image}, Timeout: 20 * time.Second})
	if err != nil {
		return nil, err
	}
	var labels map[string]string
	if err := json.Unmarshal(bytes.TrimSpace(out), &labels); err != nil {
		return nil, fmt.Errorf("étiquettes de l'image %s : %w", image, err)
	}
	var bad []string
	for k, v := range labels {
		if (k == labelManaged && v == "true") || (k == labelEnv && v == slug) || (k == labelCoolifyManaged && (v == "true" || v == "false")) ||
			(k == legacyLabels.managed && v == "true") || (k == legacyLabels.env && v == slug) { // built before the rename
			continue
		}
		// Proxies read their labels whatever their case (Coolify can run Caddy, with caddy, caddy.x and caddy_0).
		for _, reserved := range []string{"traefik", "caddy", "navirack", "gsm", "coolify"} {
			if l := strings.ToLower(k); l == reserved || strings.HasPrefix(l, reserved+".") || strings.HasPrefix(l, "caddy_") {
				bad = append(bad, k)
				break
			}
		}
	}
	sort.Strings(bad)
	return bad, nil
}

func (a *Agent) refuseRoutingLabels(slug, image string) error {
	bad, err := a.reservedLabels(slug, image)
	if err != nil || len(bad) == 0 {
		return err
	}
	return fmt.Errorf("l'image de ce projet utilise des étiquettes réservées au serveur (%s) : retirez ces lignes LABEL de son Dockerfile, puis redéployez. La version en ligne n'a pas changé", strings.Join(bad, ", "))
}

// swap starts the new container next to the running one, waits until it answers, then retires the
// old one: Traefik serves both during the overlap (same service), so the site stays online. On any
// failure the new container is removed and the previous version keeps serving.
func (a *Agent) swap(j *job, slug string, r runSpec) error {
	c := a.ecfg()
	name, next := containerName(slug), containerName(slug)+"-next"
	for _, n := range []string{name, next} {
		if err := a.refuseForeign(slug, n); err != nil {
			return err
		}
	}
	if err := a.ensureNetwork(privateNetwork(slug), slug, false); err != nil {
		return err
	}
	a.attachDatabaseAlias(slug)
	for _, n := range extraNetworks(c) {
		if err := a.ensureNetwork(n, "", n == c.CoolifyNetwork && c.ProxyMode == "coolify"); err != nil {
			return err
		}
	}
	if err := a.refuseRoutingLabels(slug, r.Image); err != nil {
		return err
	}
	volume := a.volumeName(slug)
	if err := a.ensureVolume(volume, slug); err != nil {
		return err
	}
	dir := a.engineDirMust(slug)
	envFile, labelFile := filepath.Join(dir, "env"), filepath.Join(dir, "labels")
	if _, err := os.Stat(envFile); err != nil {
		if err := writePrivate(envFile, nil); err != nil {
			return err
		}
	}
	if err := writePrivate(labelFile, keyValueFile(siteLabels(c, slug, r))); err != nil {
		return err
	}
	if st, _ := a.inspectContainer(next); st.Exists {
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", next}, Timeout: time.Minute})
	}
	if err := a.runRelease(j, slug, volume, envFile, r); err != nil {
		return err
	}
	if j.cancelled() {
		return nil
	}
	j.log("Démarrage du nouveau conteneur…")
	if _, err := a.must(Cmd{Name: "docker", Args: siteCreateArgs(c, slug, next, r.Image, volume, envFile, labelFile, r, a.imageRunsAsRoot(r.Image)), Timeout: 2 * time.Minute}); err != nil {
		return err
	}
	cleanup := func() { _, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", next}, Timeout: time.Minute}) }
	for _, n := range extraNetworks(c) {
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"network", "connect", n, next}, Timeout: 30 * time.Second}); err != nil {
			cleanup()
			return err
		}
	}
	if _, err := a.must(Cmd{Name: "docker", Args: []string{"start", next}, Timeout: 2 * time.Minute}); err != nil {
		cleanup()
		return err
	}
	if err := a.waitHealthy(j, next, c.EdgeNetwork, r); err != nil {
		if out, lerr := a.run.Run(Cmd{Name: "docker", Args: []string{"logs", "--tail", "30", next}, Timeout: 30 * time.Second}); lerr == nil {
			for _, l := range splitLines(string(out.Stdout) + string(out.Stderr)) {
				j.log("  %s", l)
			}
			if basedirRefused(out) {
				j.log(basedirAdvice)
			}
		}
		cleanup()
		return err
	}
	if j.cancelled() {
		cleanup()
		return nil
	}
	// Shown to the visitor, PHP's fatal error is an answer 200: only the log says that no page works.
	if out, err := a.run.Run(Cmd{Name: "docker", Args: []string{"logs", "--tail", "50", next}, Timeout: 30 * time.Second}); err == nil && basedirRefused(out) {
		j.log(basedirAdvice)
		cleanup()
		return errors.New("PHP refuse de s'exécuter à cause de open_basedir")
	}
	j.log("Contrôle de santé : réponse HTTP reçue")
	// Routes and stored settings: a live change made during the build (engineRoutes) wins over the
	// domains this deployment was sent.
	e := a.engine()
	e.routesMu.Lock()
	defer e.routesMu.Unlock()
	if j.cancelled() { // cancelled, or removed, while this waited
		cleanup()
		return nil
	}
	if raw, err := os.ReadFile(filepath.Join(dir, "spec.json")); err == nil {
		var prev runSpec
		if json.Unmarshal(raw, &prev) == nil && prev.RoutesAt > j.created {
			r.Domains, r.Middlewares, r.RoutesAt = prev.Domains, prev.Middlewares, prev.RoutesAt
		}
	}
	if c.fileRoutes() {
		if err := a.writeRoutes(slug, r); err != nil {
			cleanup()
			return err
		}
	}
	// Recorded before the current container stops: from here on, a stop of the agent is finished by its next start (finishSwaps).
	b, _ := json.Marshal(r)
	if err := writePrivate(filepath.Join(dir, "spec.json"), b); err != nil {
		return err
	}
	if err := a.switchTo(slug, r); err != nil {
		return err
	}
	j.log("Bascule du trafic terminée")
	a.runPostDeploy(j, containerName(slug), r)
	a.pruneImages(slug, r.Image)
	return nil
}

// basedirRefused: the site's own open_basedir keeps PHP from the script loaded before each page (packs/php).
func basedirRefused(logs Result) bool {
	s := string(logs.Stdout) + string(logs.Stderr)
	return strings.Contains(s, "open_basedir") && strings.Contains(s, "/usr/local/navirack/")
}

const basedirAdvice = "PHP refuse un fichier à cause de open_basedir (.user.ini ou .htaccess du site) : ajoutez-y « :/usr/local/navirack », ou retirez cette ligne."

// switchTo retires the site's current container for its "-next" one, without a request sent to the container that stops.
func (a *Agent) switchTo(slug string, r runSpec) error {
	e, c := a.engine(), a.ecfg()
	if st, _ := a.inspectContainer(containerName(slug)); !st.Exists || !c.fileRoutes() || len(r.Domains) == 0 {
		return a.takePlace(slug)
	}
	ip, err := a.addressOn(containerName(slug)+"-next", c.EdgeNetwork)
	if err != nil || ip == "" {
		return a.takePlace(slug)
	}
	pinned := r
	pinned.pinnedTo = "http://" + ip + ":" + strconv.Itoa(r.Port)
	if err := a.writeRoutes(slug, pinned); err != nil {
		return err
	}
	e.sleep(routesSettle)
	err = a.takePlace(slug)
	if err == nil {
		e.sleep(routesSettle)
	}
	if werr := a.writeRoutes(slug, r); err == nil {
		err = werr
	}
	return err
}

// addressOn: address of a container on a network, empty when it has none.
func (a *Agent) addressOn(name, network string) (string, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", `{{with index .NetworkSettings.Networks "` + network + `"}}{{.IPAddress}}{{end}}`, name}, Timeout: 20 * time.Second})
	return strings.TrimSpace(string(out)), err
}

// takePlace replaces the site's current container, if any, with its "-next" one.
func (a *Agent) takePlace(slug string) error {
	name := containerName(slug)
	if st, _ := a.inspectContainer(name); st.Exists {
		defer a.closeSiteTerms(slug)() // they share the network of the container that goes away
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"stop", "-t", "20", name}, Timeout: time.Minute})
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute}); err != nil {
			return err
		}
	}
	_, err := a.must(Cmd{Name: "docker", Args: []string{"rename", name + "-next", name}, Timeout: 30 * time.Second})
	return err
}

// waitHealthy waits until the container answers HTTP (any status below 500) on its port, probed by the
// agent from the host on the edge network: no curl or wget is needed in the image.
func (a *Agent) waitHealthy(j *job, name, network string, r runSpec) error {
	e := a.engine()
	deadline := time.Now().Add(a.ecfg().HealthTimeout)
	host := ""
	if len(r.Domains) > 0 {
		host = r.Domains[0]
	}
	last := ""
	for {
		if j.cancelled() {
			return nil
		}
		st, err := a.inspectContainer(name)
		if err != nil {
			return err
		}
		if st.Exists && st.Restarts > 0 {
			// Docker restarts it at once (restart policy): its state reads "running" again, so say what happened.
			return fmt.Errorf("le conteneur s'est arrêté au démarrage et Docker l'a relancé %d fois", st.Restarts)
		}
		if !st.Exists || st.Status == "exited" || st.Status == "dead" {
			return fmt.Errorf("le conteneur s'est arrêté au démarrage (état %s)", st.Status)
		}
		if st.Status == "running" {
			ip, err := a.addressOn(name, network)
			if err == nil && ip != "" {
				code, perr := e.probe("http://"+ip+":"+strconv.Itoa(r.Port)+r.HealthPath, host)
				if perr == nil && code > 0 && code < 500 {
					return nil
				}
				if perr != nil {
					last = perr.Error()
				} else {
					last = "HTTP " + strconv.Itoa(code)
				}
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("contrôle de santé : pas de réponse correcte sur le port %d (%s)", r.Port, last)
		}
		e.sleep(2 * time.Second)
	}
}

// pruneImages keeps the last KeepImages images of the environment, plus the one deployed and any image a container uses.
func (a *Agent) pruneImages(slug, current string) {
	byTag := map[string]string{}
	var tags []string
	for _, repo := range []string{imageRepo, legacyImageRepo} {
		out, err := a.must(Cmd{Name: "docker", Args: []string{"image", "ls", "--filter", "reference=" + repo + slug, "--format", "{{.Tag}}"}, Timeout: 30 * time.Second})
		if err != nil {
			continue
		}
		for _, t := range strings.Fields(string(out)) {
			if _, seen := byTag[t]; !seen {
				tags = append(tags, t)
				byTag[t] = repo
			}
		}
	}
	// An image a container still runs (or can restart from) is never removed, whatever its age.
	inUse := map[string]bool{}
	if out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--format", "{{.Image}}"}, Timeout: 30 * time.Second}); err == nil {
		for _, img := range strings.Fields(string(out)) {
			inUse[img] = true
		}
	} else {
		return // without the list of images in use, removing nothing is the safe choice
	}
	for _, tag := range imagesToPrune(tags, current, a.ecfg().KeepImages) {
		if inUse[byTag[tag]+slug+":"+tag] {
			continue
		}
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"image", "rm", byTag[tag] + slug + ":" + tag}, Timeout: 2 * time.Minute, Background: true})
	}
}

func imagesToPrune(tags []string, current string, keep int) []string {
	var ours []string
	for _, t := range tags {
		if jobIDRe.MatchString(t) {
			ours = append(ours, t)
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(ours)))
	cur := current[strings.LastIndex(current, ":")+1:]
	var out []string
	for i, t := range ours {
		if i >= keep && t != cur {
			out = append(out, t)
		}
	}
	return out
}

// engineRollback recreates the site container from a stored image, with the stored settings.
func (a *Agent) engineRollback(slug, image string) (deployResult, error) {
	if err := checkSlug(slug); err != nil {
		return deployResult{}, err
	}
	prefix := imageRepo + slug + ":"
	if !strings.HasPrefix(image, prefix) && !strings.HasPrefix(image, legacyImageRepo+slug+":") {
		return deployResult{}, fmt.Errorf("image %s was not built by the native engine for %s", image, slug)
	}
	if !jobIDRe.MatchString(image[strings.LastIndex(image, ":")+1:]) {
		return deployResult{}, fmt.Errorf("image %s was not built by the native engine for %s", image, slug)
	}
	raw, err := os.ReadFile(filepath.Join(a.engineDir(slug), "spec.json"))
	if err != nil {
		return deployResult{}, errors.New("no previous deployment of this environment on this server")
	}
	var r runSpec
	if err := json.Unmarshal(raw, &r); err != nil {
		return deployResult{}, err
	}
	if _, err := a.must(Cmd{Name: "docker", Args: []string{"image", "inspect", "-f", "{{.Id}}", image}, Timeout: 20 * time.Second}); err != nil {
		return deployResult{}, fmt.Errorf("image %s no longer available (only the last %d are kept)", image, a.ecfg().KeepImages)
	}
	r.Image = image
	return a.startJob(slug, newJobID(), image, func(j *job) error {
		j.log("Retour à l'image %s", image)
		return a.swap(j, slug, r)
	}), nil
}

func (a *Agent) engineJob(slug, id string) (jobView, error) {
	if err := checkSlug(slug); err != nil {
		return jobView{}, err
	}
	if !jobIDRe.MatchString(id) {
		return jobView{}, errors.New("invalid job id")
	}
	e := a.engine()
	e.mu.Lock()
	j := e.jobs[id]
	e.mu.Unlock()
	if j != nil && j.Slug == slug {
		return j.view(), nil
	}
	raw, err := os.ReadFile(filepath.Join(a.engineDir(slug), "jobs", id+".json"))
	if err != nil {
		return jobView{}, fmt.Errorf("unknown job %s", id)
	}
	var v jobView
	if err := json.Unmarshal(raw, &v); err != nil {
		return jobView{}, err
	}
	if v.Status == "queued" || v.Status == "running" { // the agent restarted during the job
		v.Status = "failed"
		v.Logs = append(v.Logs, "ERREUR : travail interrompu (agent redémarré) ; la version précédente reste en ligne.")
	}
	return v, nil
}

func (a *Agent) engineCancel(slug, id string) error {
	if !jobIDRe.MatchString(id) {
		return errors.New("invalid job id")
	}
	e := a.engine()
	e.mu.Lock()
	j := e.jobs[id]
	e.mu.Unlock()
	if j == nil || j.Slug != slug {
		return nil
	}
	j.cancelOnce.Do(func() { close(j.cancel) })
	return nil
}

// dbContainers lists this environment's own database containers (label filters only).
func (a *Agent) dbContainers(slug string) []string {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--filter", "label=" + labelManaged + "=true", "--filter", "label=" + labelEnv + "=" + slug,
		"--filter", "label=" + labelRole + "=db", "--format", "{{.Names}}"}, Timeout: 20 * time.Second})
	if err != nil {
		return nil
	}
	return strings.Fields(string(out))
}

// engineAction: start, stop, restart or remove the environment (site container and its databases).
func (a *Agent) engineAction(slug, action string) error {
	if err := checkSlug(slug); err != nil {
		return err
	}
	name := containerName(slug)
	st, err := a.inspectContainer(name)
	if err != nil {
		return err
	}
	if st.Exists && (!st.Managed || st.Env != slug) {
		return fmt.Errorf("isolation: container %s was not created by Navirack for %s, it is left untouched", name, slug)
	}
	dbs := a.dbContainers(slug)
	if action != "start" {
		defer a.closeSiteTerms(slug)() // they use the site's network and volume
	}
	switch action {
	case "start":
		if !st.Exists {
			return fmt.Errorf("no container for %s: deploy it first", slug)
		}
		for _, d := range dbs {
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"start", d}, Timeout: time.Minute})
		}
		_, err := a.must(Cmd{Name: "docker", Args: []string{"start", name}, Timeout: 2 * time.Minute})
		return err
	case "stop":
		if st.Exists {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"stop", "-t", "20", name}, Timeout: 2 * time.Minute}); err != nil {
				return err
			}
		}
		for _, d := range dbs {
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"stop", "-t", "30", d}, Timeout: 2 * time.Minute})
		}
		return nil
	case "restart":
		if !st.Exists {
			return fmt.Errorf("no container for %s: deploy it first", slug)
		}
		for _, d := range dbs {
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"start", d}, Timeout: time.Minute})
		}
		_, err := a.must(Cmd{Name: "docker", Args: []string{"restart", "-t", "20", name}, Timeout: 2 * time.Minute})
		return err
	case "remove":
		// Its deployments stop, and a switch already begun ends first: it would write the routes of the removed site again.
		e := a.engine()
		e.mu.Lock()
		for _, j := range e.jobs {
			if j.Slug == slug {
				j.cancelOnce.Do(func() { close(j.cancel) })
			}
		}
		e.mu.Unlock()
		e.routesMu.Lock()
		defer e.routesMu.Unlock()
		for _, n := range []string{name, name + "-next"} {
			if s, _ := a.inspectContainer(n); s.Exists && s.Managed && s.Env == slug {
				if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", n}, Timeout: 2 * time.Minute}); err != nil {
					return err
				}
			}
		}
		for _, d := range dbs {
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", d}, Timeout: 2 * time.Minute})
		}
		for _, repo := range []string{imageRepo, legacyImageRepo} {
			if out, err := a.must(Cmd{Name: "docker", Args: []string{"image", "ls", "--filter", "reference=" + repo + slug, "--format", "{{.Repository}}:{{.Tag}}"}, Timeout: 30 * time.Second}); err == nil {
				for _, img := range strings.Fields(string(out)) {
					_, _ = a.must(Cmd{Name: "docker", Args: []string{"image", "rm", img}, Timeout: 2 * time.Minute})
				}
			}
		}
		vols := []string{a.volumeName(slug), dbVolume(slug, "redis"), dbVolume(slug, "postgresql")}
		for _, v := range vols {
			if a.labelOf("volume", v) == "true" {
				_, _ = a.must(Cmd{Name: "docker", Args: []string{"volume", "rm", v}, Timeout: time.Minute})
			}
		}
		if a.labelOf("network", privateNetwork(slug)) == "true" {
			a.detachDatabaseAlias(slug)
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"network", "rm", privateNetwork(slug)}, Timeout: time.Minute})
		}
		if c := a.ecfg(); c.fileRoutes() {
			for _, f := range []string{routeFile(c, slug), certFile(c, slug)} {
				if err := os.Remove(f); err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
		}
		return os.RemoveAll(a.engineDir(slug))
	}
	return fmt.Errorf("unknown action %q", action)
}

// labelOf returns the navirack.managed label of a volume or network ("" when absent or missing).
func (a *Agent) labelOf(kind, name string) string {
	return a.labelValue(kind, name, labelManaged)
}

// labelValue returns one label of a volume or network ("" when absent or missing).
func (a *Agent) labelValue(kind, name, key string) string {
	out, err := a.must(Cmd{Name: "docker", Args: []string{kind, "inspect", "-f", `{{index .Labels "` + key + `"}}`, name}, Timeout: 20 * time.Second})
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func (a *Agent) engineStatus(slug string) (string, error) {
	if err := checkSlug(slug); err != nil {
		return "", err
	}
	st, err := a.inspectContainer(containerName(slug))
	if err != nil {
		return "unknown", err
	}
	if !st.Exists || !st.Managed || st.Env != slug {
		return "unknown", nil
	}
	switch st.Status {
	case "running":
		return "running", nil
	case "exited", "created", "paused":
		return "stopped", nil
	case "restarting", "dead":
		return "error", nil
	}
	return "unknown", nil
}

type dbResult struct {
	Ref  string `json:"ref"`
	Host string `json:"host"`
}

// engineDbCreate: one-click database (Redis/Valkey or PostgreSQL) on the environment's private
// network, without any published port; only the environment reaches it.
func (a *Agent) engineDbCreate(slug, kind, password string, memMb int) (dbResult, error) {
	if err := checkSlug(slug); err != nil {
		return dbResult{}, err
	}
	if kind != "redis" && kind != "postgresql" {
		return dbResult{}, fmt.Errorf("unknown database kind %q", kind)
	}
	if !dbPassRe.MatchString(password) {
		return dbResult{}, errors.New("invalid database password")
	}
	if memMb == 0 {
		memMb = 256
	}
	if memMb < 32 || memMb > 16384 {
		return dbResult{}, errors.New("invalid memory limit")
	}
	name := dbContainer(slug, kind)
	st, err := a.inspectContainer(name)
	if err != nil {
		return dbResult{}, err
	}
	if st.Exists {
		if !st.Managed || st.Env != slug {
			return dbResult{}, fmt.Errorf("isolation: container %s was not created by Navirack, it is left untouched", name)
		}
		return dbResult{Ref: name, Host: name}, nil
	}
	if err := a.ensureNetwork(privateNetwork(slug), slug, false); err != nil {
		return dbResult{}, err
	}
	if err := a.ensureVolume(dbVolume(slug, kind), slug); err != nil {
		return dbResult{}, err
	}
	vars := map[string]string{}
	if kind == "redis" {
		vars["REDIS_PASSWORD"] = password
		vars["NAVIRACK_MAXMEMORY"] = strconv.Itoa(memMb*8/10) + "mb"
	} else {
		vars["POSTGRES_USER"], vars["POSTGRES_DB"], vars["POSTGRES_PASSWORD"] = "app", "app", password
	}
	envFile := filepath.Join(a.engineDirMust(slug), "db-"+kind+".env")
	if err := writePrivate(envFile, keyValueFile(vars)); err != nil {
		return dbResult{}, err
	}
	if _, err := a.must(Cmd{Name: "docker", Args: dbRunArgs(a.ecfg(), slug, kind, memMb, envFile), Timeout: 10 * time.Minute, Background: true}); err != nil {
		return dbResult{}, err
	}
	return dbResult{Ref: name, Host: name}, nil
}

func (a *Agent) engineDbRemove(slug, kind string) error {
	if err := checkSlug(slug); err != nil {
		return err
	}
	if kind != "redis" && kind != "postgresql" {
		return fmt.Errorf("unknown database kind %q", kind)
	}
	name := dbContainer(slug, kind)
	st, err := a.inspectContainer(name)
	if err != nil {
		return err
	}
	if st.Exists {
		if !st.Managed || st.Env != slug {
			return fmt.Errorf("isolation: container %s was not created by Navirack, it is left untouched", name)
		}
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: 2 * time.Minute}); err != nil {
			return err
		}
	}
	if a.labelOf("volume", dbVolume(slug, kind)) == "true" {
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"volume", "rm", dbVolume(slug, kind)}, Timeout: time.Minute})
	}
	_ = os.Remove(filepath.Join(a.engineDir(slug), "db-"+kind+".env"))
	return nil
}

type engineInfoResult struct {
	Docker       string `json:"docker"`
	ProxyMode    string `json:"proxyMode"`
	ProxyRunning bool   `json:"proxyRunning"`
	EdgeNetwork  string `json:"edgeNetwork"`
	Builder      string `json:"builder"`
	Sites        int    `json:"sites"`
}

// engineInfo: Docker reachable, proxy in place, number of native site containers.
func (a *Agent) engineInfo() (engineInfoResult, error) {
	c := a.ecfg()
	out, err := a.must(Cmd{Name: "docker", Args: []string{"version", "-f", "{{.Server.Version}}"}, Timeout: 20 * time.Second})
	if err != nil {
		return engineInfoResult{}, fmt.Errorf("Docker does not answer: %v", err)
	}
	res := engineInfoResult{Docker: strings.TrimSpace(string(out)), ProxyMode: c.ProxyMode, EdgeNetwork: c.EdgeNetwork, Builder: c.Builder}
	if c.ProxyMode != "none" {
		if o, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", "{{.State.Running}}", c.proxyContainer()}, Timeout: 20 * time.Second}); err == nil {
			res.ProxyRunning = strings.TrimSpace(string(o)) == "true"
		}
	}
	if o, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-q", "--filter", "label=" + labelManaged + "=true", "--filter", "label=" + labelRole + "=site"}, Timeout: 20 * time.Second}); err == nil {
		res.Sites = len(strings.Fields(string(o)))
	}
	return res, nil
}

// pickContainer chooses the site container among those labelled navirack.env=<slug>: the native one
// (navirack-<slug>) first, then any other site container (created by Coolify with the navirack.env label),
// never a database, a terminal/SFTP session or a tool container; the -next container of a deployment
// in progress only when nothing else runs.
func pickContainer(out, slug string) string {
	var other, next string
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		f := strings.Split(strings.TrimSpace(sc.Text()), "\t")
		if f[0] == "" {
			continue
		}
		for len(f) < 4 {
			f = append(f, "")
		}
		id, name, role, session := f[0], f[1], f[2], f[3]
		if session != "" || (role != "" && role != "site") {
			continue
		}
		switch name {
		case containerName(slug):
			return id
		case containerName(slug) + "-next":
			next = id
		default:
			if other == "" {
				other = id
			}
		}
	}
	if other != "" {
		return other
	}
	return next
}
