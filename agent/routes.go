package main

// Live routes: with Navirack's own proxy, the routers and the web-rule middlewares of a site live in a file of the
// proxy's watched directory (Traefik file provider), not in the container's labels. Adding or removing a domain
// or a subdomain, or changing a web rule, rewrites that file only: Traefik reloads it within a second, the
// container keeps running and no image is rebuilt (SaaS sites add customer domains all day long).
//
// The container still carries its Traefik service (navirack-<slug>@docker): during a deployment both the old and the
// new container serve that service. For the time of the switch the routes name the new container alone (pinnedTo), so that
// no request is sent to the one that stops. Its labels hold one router only,
// navirack-<slug>-idle, whose rule matches no client: without it the Docker provider would create a default router
// (Host(`<container name>`)) that skips the site's middlewares (password, IP allow list).
//
// Wildcard domains (*.client.com) are accepted only once a DNS-01 certificate resolver is configured
// (AGENT_PROXY_WILDCARD_RESOLVER): a wildcard certificate cannot be issued over HTTP-01.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// idleRule matches no client: 0.0.0.0 is never the source address of a connection.
const idleRule = "ClientIP(`0.0.0.0/32`)"

// Sensitive files, refused by the proxy (403) unless the site's owner lifted the block: secrets and
// configuration (.env*, .git, .htaccess, .htpasswd, .user.ini, editor and tool folders), logs, SQL dumps,
// backups and editor copies, databases and keys, dependency manifests and deployment files. Case-insensitive.
// .well-known (certificates, app links) is never matched.
const sensitivePaths = `(?i)(` +
	`/\.(env|git|svn|hg|bzr|htaccess|htpasswd|user\.ini|ds_store|idea|vscode|npmrc|yarnrc|composer|docker|aws|ssh)([./_-][^/]*)?(/.*)?$` +
	`|\.(log|sql|bak|old|orig|save|swp|swo|sqlite|sqlite3|db|pem|key|p12|pfx|kdbx)$` +
	`|\.sql\.(gz|bz2|xz|zip)$|~$` +
	`|/(error_log|php_errors?\.log|composer\.(json|lock)|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|docker-compose\.ya?ml|compose\.ya?ml|dockerfile(\.navirack)?|web\.config|wp-config\.php\.[^/]+)$` +
	`)`

// denyAllRange: no client address is in it, so the IP allow list answers 403 to everyone.
const denyAllRange = "255.255.255.255/32"

// sensitivePriority puts the deny routers before the site's own (Traefik's default priority is the rule length).
const sensitivePriority = "100000"

func sensitiveRule(hostRule string) string {
	return "(" + hostRule + ") && PathRegexp(`" + sensitivePaths + "`)"
}

var wildcardRe = regexp.MustCompile(`^\*\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$`)

// fileRoutes: the sites' routes are written to the proxy's watched directory (Navirack's own proxy, directory present).
func (c EngineConfig) fileRoutes() bool {
	if c.ProxyMode != "navirack" || c.RoutesDir == "" {
		return false
	}
	st, err := os.Stat(c.RoutesDir)
	return err == nil && st.IsDir()
}

func routeFile(c EngineConfig, slug string) string {
	return filepath.Join(c.RoutesDir, "site-"+slug+".yml")
}

// checkDomain validates one domain of a site; a wildcard needs a DNS-01 resolver and the file routes.
func checkDomain(c EngineConfig, d string) (string, error) {
	d = strings.ToLower(d)
	if strings.HasPrefix(d, "*.") {
		if !wildcardRe.MatchString(d) {
			return "", fmt.Errorf("invalid domain %q", d)
		}
		if c.WildcardResolver == "" || !c.fileRoutes() {
			return "", fmt.Errorf("wildcard domain %q needs a DNS-01 certificate resolver (AGENT_PROXY_WILDCARD_RESOLVER)", d)
		}
		return d, nil
	}
	if !domainRe.MatchString(d) {
		return "", fmt.Errorf("invalid domain %q", d)
	}
	return d, nil
}

// ruleFor renders the Traefik rule of a list of domains: Host() for a name, HostRegexp() for a wildcard
// (one label, so *.client.com matches shop.client.com but neither client.com nor a.b.client.com).
func ruleFor(domains []string) string {
	parts := make([]string, 0, len(domains))
	for _, d := range domains {
		if strings.HasPrefix(d, "*.") {
			parts = append(parts, "HostRegexp(`^[a-z0-9-]+"+regexp.QuoteMeta(strings.TrimPrefix(d, "*"))+"$`)")
		} else {
			parts = append(parts, "Host(`"+d+"`)")
		}
	}
	return strings.Join(parts, " || ")
}

// yamlNode is a nested map rendered as YAML with JSON-quoted scalars (a JSON string is a valid YAML scalar),
// so that no value (regex, bcrypt hash, header) can break out of its key.
type yamlNode map[string]interface{}

func (n yamlNode) set(path []string, v interface{}) {
	cur := n
	for _, p := range path[:len(path)-1] {
		next, ok := cur[p].(yamlNode)
		if !ok {
			next = yamlNode{}
			cur[p] = next
		}
		cur = next
	}
	cur[path[len(path)-1]] = v
}

// quote renders a JSON string or array without HTML escaping (rules hold && and <, > in regexes).
func quote(v interface{}) string {
	var buf strings.Builder
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return strings.TrimSuffix(buf.String(), "\n")
}

func (n yamlNode) render(b *strings.Builder, indent string) {
	keys := make([]string, 0, len(n))
	for k := range n {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		kq := quote(k)
		switch v := n[k].(type) {
		case yamlNode:
			fmt.Fprintf(b, "%s%s:\n", indent, kq)
			v.render(b, indent+"  ")
		case certList:
			fmt.Fprintf(b, "%s%s:\n", indent, kq)
			v.render(b, indent+"  ")
		case []string, []map[string]string, map[string]string: // JSON flow collections are valid YAML
			q := quote(v)
			fmt.Fprintf(b, "%s%s: %s\n", indent, kq, q)
		case string, int, bool:
			q := quote(fmt.Sprint(v))
			fmt.Fprintf(b, "%s%s: %s\n", indent, kq, q)
		default: // one wrong value makes the proxy drop every route file
			panic(fmt.Sprintf("routes: %s: unexpected %T", k, v))
		}
	}
}

// A deployment runs the new container beside the current one, behind the same service, before it answers: a connection
// one of them refuses is tried again on the other, so that visitors never see the overlap (or a version that fails).
const (
	retryAttempts = "3"
	retryInterval = "50ms"
)

// compressTypes: what the proxy compresses when the site did not do it itself (Node, Python, Go and Java apps rarely
// do; an answer already compressed passes as is). Text only: images and videos gain nothing, and event streams
// (text/event-stream) must reach the visitor at once.
var compressTypes = []string{"text/html", "text/css", "text/plain", "text/xml", "text/javascript", "application/javascript",
	"application/json", "application/manifest+json", "application/xml", "application/rss+xml", "image/svg+xml"}

// Switch of a deployment. Traefik learns of a stopped container up to two seconds later (it groups Docker's events), and
// a request sent meanwhile to an address that is gone waits up to 30 s. The routes therefore leave the old container
// before it stops, and come back to the Docker service (which follows a change of address) once Traefik knows.
const (
	switchSuffix = "-switch"
	routesSettle = 3 * time.Second
)

// siteRoutes renders the dynamic configuration of a site: HTTP and HTTPS routers on all its domains, one HTTPS
// router per wildcard (its own DNS-01 certificate), and its web-rule middlewares (already checked: only
// traefik.http.middlewares.navirack-<slug>-* keys). Domains covered by the site's own certificate (own) get an HTTPS
// router without certificate resolver: the proxy serves that certificate from its TLS store (certs.go).
// nil when the site has no domain.
func siteRoutes(c EngineConfig, slug string, r runSpec, own ...string) []byte {
	if len(r.Domains) == 0 {
		return nil
	}
	svc := "navirack-" + slug
	covered := map[string]bool{}
	for _, d := range own {
		covered[d] = true
	}
	var public, owned, wildcards []string // .localhost names (development) get no certificate
	for _, d := range r.Domains {
		switch {
		case strings.HasPrefix(d, "*."):
			wildcards = append(wildcards, d)
		case covered[d]:
			owned = append(owned, d)
		case !strings.HasSuffix(d, ".localhost"):
			public = append(public, d)
		}
	}
	// Middlewares defined in this file are referenced by their bare name; the shared firewall keeps its @file.
	chain := func(withRedirect bool) []string {
		out := []string{}
		for _, m := range r.Middlewares.Chain {
			if !withRedirect && m == "navirack-"+slug+"-https" {
				continue
			}
			out = append(out, m)
		}
		return append(out, svc+"-compress", svc+"-retry")
	}
	root := yamlNode{}
	root.set([]string{"http", "middlewares", svc + "-compress", "compress"}, yamlNode{"includedContentTypes": compressTypes})
	target := svc + "@docker"
	if r.pinnedTo != "" {
		target = svc + switchSuffix
		root.set([]string{"http", "services", target, "loadBalancer", "servers"}, []map[string]string{{"url": r.pinnedTo}})
	}
	root.set([]string{"http", "middlewares", svc + "-retry", "retry"}, yamlNode{"attempts": retryAttempts, "initialInterval": retryInterval})
	router := func(name, rule, entry string, mw []string) yamlNode {
		n := yamlNode{"rule": rule, "entryPoints": []string{entry}, "service": target}
		if len(mw) > 0 {
			n["middlewares"] = mw
		}
		root.set([]string{"http", "routers", name}, n)
		return n
	}
	router(svc+"-http", ruleFor(r.Domains), c.EntryHTTP, chain(len(public)+len(owned)+len(wildcards) > 0))
	if len(public) > 0 {
		n := router(svc+"-https", ruleFor(public), c.EntryHTTPS, chain(false))
		n["tls"] = yamlNode{"certResolver": c.CertResolver}
	}
	if len(owned) > 0 {
		n := router(svc+"-https-own", ruleFor(owned), c.EntryHTTPS, chain(false))
		n["tls"] = yamlNode{"options": "default"}
	}
	for i, w := range wildcards {
		n := router(fmt.Sprintf("%s-wildcard%d", svc, i+1), ruleFor([]string{w}), c.EntryHTTPS, chain(false))
		n["tls"] = yamlNode{"certResolver": c.WildcardResolver, "domains": []map[string]string{{"main": w}}}
	}
	if r.Middlewares.BlockSensitive {
		deny := svc + "-sensitive-deny"
		root.set([]string{"http", "middlewares", deny, "ipAllowList", "sourceRange"}, []string{denyAllRange})
		add := func(name, rule, entry string, tls yamlNode) {
			n := yamlNode{"rule": sensitiveRule(rule), "priority": sensitivePriority, "entryPoints": []string{entry}, "service": target, "middlewares": []string{deny}}
			if tls != nil {
				n["tls"] = tls
			}
			root.set([]string{"http", "routers", deny + "-" + name}, n)
		}
		add("http", ruleFor(r.Domains), c.EntryHTTP, nil)
		if len(public) > 0 {
			add("https", ruleFor(public), c.EntryHTTPS, yamlNode{"certResolver": c.CertResolver})
		}
		for i, w := range wildcards {
			add(fmt.Sprintf("wildcard%d", i+1), ruleFor([]string{w}), c.EntryHTTPS, yamlNode{"certResolver": c.WildcardResolver, "domains": []map[string]string{{"main": w}}})
		}
	}
	relayFromRoutes(root, slug, r.Middlewares.RelayFrom)
	if r.Middlewares.Relay != nil {
		relayRoutes(root, c, slug, r, func(d string) yamlNode {
			switch {
			case strings.HasPrefix(d, "*."):
				return yamlNode{"certResolver": c.WildcardResolver, "domains": []map[string]string{{"main": d}}}
			case covered[d]:
				return yamlNode{"options": "default"}
			case strings.HasSuffix(d, ".localhost"):
				return nil
			}
			return yamlNode{"certResolver": c.CertResolver}
		})
	} else if m := r.Middlewares.Maintenance; m != nil {
		page := svc + "-maintenance"
		root.set([]string{"http", "services", page, "loadBalancer", "servers"}, []map[string]string{{"url": "http://" + maintenanceContainer + ":" + maintenancePort}})
		root.set([]string{"http", "middlewares", page + "-path", "replacePath", "path"}, "/m/"+slug)
		add := func(name, rule, entry string, tls yamlNode, mw []string) {
			n := yamlNode{"rule": maintenanceRule(rule, m.Allow), "priority": maintenancePriority, "entryPoints": []string{entry}, "service": page, "middlewares": append(mw, page+"-path")}
			if tls != nil {
				n["tls"] = tls
			}
			root.set([]string{"http", "routers", page + "-" + name}, n)
		}
		// Plain HTTP keeps its redirection to HTTPS when the site forces it.
		redirect := []string{}
		for _, c := range r.Middlewares.Chain {
			if c == svc+"-https" && len(public)+len(owned)+len(wildcards) > 0 {
				redirect = append(redirect, c)
			}
		}
		add("http", ruleFor(r.Domains), c.EntryHTTP, nil, redirect)
		if len(public) > 0 {
			add("https", ruleFor(public), c.EntryHTTPS, yamlNode{"certResolver": c.CertResolver}, nil)
		}
		if len(owned) > 0 {
			add("https-own", ruleFor(owned), c.EntryHTTPS, yamlNode{"options": "default"}, nil)
		}
		for i, w := range wildcards {
			add(fmt.Sprintf("wildcard%d", i+1), ruleFor([]string{w}), c.EntryHTTPS, yamlNode{"certResolver": c.WildcardResolver, "domains": []map[string]string{{"main": w}}}, nil)
		}
	}
	prefix := "traefik.http.middlewares."
	for k, v := range r.Middlewares.Labels {
		name, rest, _ := strings.Cut(strings.TrimPrefix(k, prefix), ".")
		root.set(append([]string{"http", "middlewares", name}, strings.Split(rest, ".")...), v)
	}
	var b strings.Builder
	b.WriteString("# Managed by the Navirack agent: routes of " + svc + ". Rewritten when its domains or web rules change.\n")
	root.render(&b, "")
	return []byte(b.String())
}

// writeRoutes writes (or removes, without domains) the site's route file atomically: the temporary name ends
// in .tmp, an extension the file provider does not load.
func (a *Agent) writeRoutes(slug string, r runSpec) error {
	c := a.ecfg()
	file := routeFile(c, slug)
	// The page server first: the maintenance routers must find it when the proxy loads them.
	if err := a.syncMaintenance(slug, r.Middlewares.Maintenance); err != nil {
		return err
	}
	data := siteRoutes(c, slug, r, a.ownDomains(slug)...)
	if data == nil {
		if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	tmp := filepath.Join(c.RoutesDir, ".site-"+slug+".yml.tmp")
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o644)
	return os.Rename(tmp, file)
}

type routesResult struct {
	// Applied: the proxy serves the new domains now. Otherwise Reason says why a redeployment is needed:
	// proxy (labels routing: Coolify's proxy or no file provider), undeployed, legacy (container created
	// before live routes, its labels still route the old domains).
	Applied bool   `json:"applied"`
	Reason  string `json:"reason,omitempty"`
}

// engineRoutes applies new domains and web-rule middlewares without touching the container.
func (a *Agent) engineRoutes(slug string, domains []string, m middlewares) (routesResult, error) {
	if err := checkSlug(slug); err != nil {
		return routesResult{}, err
	}
	c := a.ecfg()
	if len(domains) > 100 {
		return routesResult{}, errors.New("too many domains")
	}
	clean := make([]string, 0, len(domains))
	for _, d := range domains {
		v, err := checkDomain(c, d)
		if err != nil {
			return routesResult{}, err
		}
		clean = append(clean, v)
	}
	mw, err := checkMiddlewares(slug, m)
	if err != nil {
		return routesResult{}, err
	}
	if !c.fileRoutes() {
		return routesResult{Reason: "proxy"}, nil
	}
	if err := a.refuseForeign(slug, containerName(slug)); err != nil {
		return routesResult{}, err
	}
	e := a.engine()
	e.routesMu.Lock()
	defer e.routesMu.Unlock()
	specFile := filepath.Join(a.engineDir(slug), "spec.json")
	raw, err := os.ReadFile(specFile)
	if err != nil {
		return routesResult{Reason: "undeployed"}, nil
	}
	var r runSpec
	if err := json.Unmarshal(raw, &r); err != nil {
		return routesResult{}, err
	}
	if a.legacyRouted(slug) {
		return routesResult{Reason: "legacy"}, nil
	}
	if len(r.Domains) == 0 && len(clean) > 0 {
		return routesResult{Reason: "undeployed"}, nil // created without a domain: traefik.enable=false on the container
	}
	r.Domains, r.Middlewares, r.RoutesAt = clean, mw, time.Now().UnixNano()
	if err := a.writeRoutes(slug, r); err != nil {
		return routesResult{}, err
	}
	b, _ := json.Marshal(r)
	if err := writePrivate(specFile, b); err != nil {
		return routesResult{}, err
	}
	return routesResult{Applied: true}, nil
}

// legacyRouted: the running container still declares its routers in labels (created before live routes).
func (a *Agent) legacyRouted(slug string) bool {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", `{{index .Config.Labels "traefik.http.routers.navirack-` + slug + `-http.rule"}}`, containerName(slug)}, Timeout: 20 * time.Second})
	return err == nil && strings.TrimSpace(string(out)) != ""
}
