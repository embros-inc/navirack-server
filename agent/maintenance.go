package main

// Maintenance mode of a site, served by the proxy: whatever the site's technology, visitors get a 503 page with
// Retry-After (search engines keep the site's ranking) while the addresses the owner allows still reach the site.
//
// With Navirack's own proxy (file routes), the site's route file gets one more router per entry point, matching the
// site's domains except the allowed addresses, with a higher priority than the site's own routers. Those routers send
// the request to a small shared page server (navirack-maintenance, nginx without privileges, read-only), which answers
// 503 with the page written for that site. The page server runs only while at least one site is in maintenance.

import (
	"errors"
	"fmt"
	"html"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	maintenanceContainer = "navirack-maintenance"
	maintenancePort      = "8080"
	maintenancePriority  = "90000" // above the site's routers, below the sensitive-files guard
)

var maintenanceImage = env("AGENT_MAINTENANCE_IMAGE", "nginxinc/nginx-unprivileged:1.27-alpine")

// maintenanceSpec is set on a site's middlewares while it is in maintenance.
type maintenanceSpec struct {
	Title   string   `json:"title"`
	Message string   `json:"message"`
	Allow   []string `json:"allow"` // IP addresses or CIDR ranges that still reach the site
	Lang    string   `json:"lang"`
}

func checkMaintenance(m *maintenanceSpec) (*maintenanceSpec, error) {
	if m == nil {
		return nil, nil
	}
	out := &maintenanceSpec{Title: strings.TrimSpace(m.Title), Message: strings.TrimSpace(m.Message), Lang: m.Lang}
	if len(out.Title) > 120 || len(out.Message) > 2000 || !noControlText(out.Title) || !noControlText(out.Message) {
		return nil, errors.New("maintenance: invalid title or message")
	}
	if out.Lang == "" {
		out.Lang = "fr"
	}
	if len(out.Lang) > 8 || strings.Trim(out.Lang, "abcdefghijklmnopqrstuvwxyz-") != "" {
		return nil, errors.New("maintenance: invalid language")
	}
	if len(m.Allow) > 50 {
		return nil, errors.New("maintenance: 50 allowed addresses at most")
	}
	for _, a := range m.Allow {
		a = strings.TrimSpace(a)
		if _, _, err := net.ParseCIDR(a); err != nil && net.ParseIP(a) == nil {
			return nil, fmt.Errorf("maintenance: invalid address %q", a)
		}
		out.Allow = append(out.Allow, a)
	}
	return out, nil
}

// noControlText allows line breaks and tabs (a message), nothing else below space.
func noControlText(s string) bool {
	for _, r := range s {
		if r < 0x20 && r != '\n' && r != '\t' && r != '\r' {
			return false
		}
	}
	return true
}

// cloudflareClient matches the requests that come from Cloudflare's proxies.
var cloudflareClient = func() string {
	c := make([]string, 0, len(cloudflareRanges))
	for _, n := range cloudflareRanges {
		c = append(c, "ClientIP(`"+n.String()+"`)")
	}
	return "(" + strings.Join(c, " || ") + ")"
}()

// maintenanceRule matches the site's hosts except the allowed addresses.
func maintenanceRule(hostRule string, allow []string) string {
	if len(allow) == 0 {
		return hostRule
	}
	ips := make([]string, 0, len(allow))
	for _, a := range allow {
		ips = append(ips, "ClientIP(`"+a+"`)")
		if net.ParseIP(a) != nil { // behind Cloudflare the visitor is in a header, trusted from its addresses only
			ips = append(ips, "("+cloudflareClient+" && Header(`Cf-Connecting-Ip`, `"+a+"`))")
		}
	}
	return "(" + hostRule + ") && !(" + strings.Join(ips, " || ") + ")"
}

// maintenancePage is the HTML answered to visitors. Every text is escaped.
func maintenancePage(m *maintenanceSpec) []byte {
	title := m.Title
	if title == "" {
		title = "Site en maintenance"
		if m.Lang == "en" {
			title = "Down for maintenance"
		}
	}
	msg := m.Message
	if msg == "" {
		msg = "Nous faisons une courte intervention sur ce site. Merci de revenir dans quelques minutes."
		if m.Lang == "en" {
			msg = "We are doing a short intervention on this site. Please come back in a few minutes."
		}
	}
	paras := []string{}
	for _, p := range strings.Split(strings.ReplaceAll(msg, "\r\n", "\n"), "\n\n") {
		if p = strings.TrimSpace(p); p != "" {
			paras = append(paras, "<p>"+strings.ReplaceAll(html.EscapeString(p), "\n", "<br>")+"</p>")
		}
	}
	return []byte(`<!DOCTYPE html>
<html lang="` + html.EscapeString(m.Lang) + `"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>` + html.EscapeString(title) + `</title>
<style>
:root{color-scheme:light dark;--fg:#1c1917;--muted:#57534e;--bg:#fafaf9;--accent:#2f3e8f}
@media (prefers-color-scheme:dark){:root{--fg:#f5f5f4;--muted:#a8a29e;--bg:#1c1917;--accent:#9fb0ff}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:36rem;padding:2rem}
h1{font-size:1.6rem;line-height:1.25;margin:0 0 1rem;border-left:4px solid var(--accent);padding-left:.75rem}
p{color:var(--muted);margin:.5rem 0}
</style></head>
<body><main><h1>` + html.EscapeString(title) + `</h1>` + strings.Join(paras, "") + `</main></body></html>
`)
}

const maintenanceConf = `# Managed by the Navirack agent: maintenance pages of the sites.
server {
    listen ` + maintenancePort + `;
    server_tokens off;
    root /pages;
    location ~ "^/m/([a-z0-9-]{1,64})$" {
        error_page 503 /$1.html;
        return 503;
    }
    location ~ "^/[a-z0-9-]{1,64}\.html$" {
        internal;
        add_header Retry-After "600" always;
        add_header Cache-Control "no-store" always;
        add_header X-Robots-Tag "noindex" always;
    }
    location / {
        return 404;
    }
}
`

func (a *Agent) maintenanceDir() string { return filepath.Join(a.cfg.DataDir, "maintenance") }

// syncMaintenance writes or removes the site's page and starts the page server when a site needs it, or removes it
// once no site is in maintenance any more.
func (a *Agent) syncMaintenance(slug string, m *maintenanceSpec) error {
	dir := a.maintenanceDir()
	pages := filepath.Join(dir, "pages")
	if err := os.MkdirAll(pages, 0o755); err != nil {
		return err
	}
	_ = os.Chmod(dir, 0o755)
	_ = os.Chmod(pages, 0o755)
	page := filepath.Join(pages, slug+".html")
	if m == nil {
		// Leaving maintenance never fails a deployment or a route change: a page server left running is harmless.
		if st, err := os.Stat(page); err == nil && maintenanceGrace > 0 {
			time.AfterFunc(maintenanceGrace, func() { a.endMaintenance(page, st.ModTime()) })
		} else {
			a.endMaintenance(page, time.Time{})
		}
		return nil
	}
	maintenanceMu.Lock()
	defer maintenanceMu.Unlock()
	tmp := page + ".tmp"
	if err := os.WriteFile(tmp, maintenancePage(m), 0o644); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o644)
	if err := os.Rename(tmp, page); err != nil {
		return err
	}
	return a.ensureMaintenanceServer()
}

// maintenanceGrace: the proxy reads its routes again within two seconds. Until then it still sends visitors to the page,
// which must be there.
var (
	maintenanceGrace = 10 * time.Second
	maintenanceMu    sync.Mutex
)

// endMaintenance removes a page, unless the site went back to maintenance since (written is then older than the page),
// and the page server with the last one.
func (a *Agent) endMaintenance(page string, written time.Time) {
	maintenanceMu.Lock()
	defer maintenanceMu.Unlock()
	if st, err := os.Stat(page); err == nil && !written.IsZero() && !st.ModTime().Equal(written) {
		return
	}
	_ = os.Remove(page)
	if left, _ := filepath.Glob(filepath.Join(filepath.Dir(page), "*.html")); len(left) == 0 {
		_ = a.stopMaintenanceServer()
	}
}

func (a *Agent) ensureMaintenanceServer() error {
	dir := a.maintenanceDir()
	conf := filepath.Join(dir, "default.conf")
	if cur, err := os.ReadFile(conf); err != nil || string(cur) != maintenanceConf {
		if err := os.WriteFile(conf, []byte(maintenanceConf), 0o644); err != nil {
			return err
		}
		_ = os.Chmod(conf, 0o644)
		// A changed configuration: the running server is recreated below.
		_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", maintenanceContainer}, Timeout: time.Minute})
	}
	st, err := a.inspectContainer(maintenanceContainer)
	if err != nil {
		return err
	}
	if st.Exists {
		if !st.Managed {
			return fmt.Errorf("isolation: container %s was not created by Navirack, it is left untouched", maintenanceContainer)
		}
		if st.Status == "running" {
			return nil
		}
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", maintenanceContainer}, Timeout: time.Minute})
	}
	args := []string{"run", "-d", "--name", maintenanceContainer,
		"--label", labelManaged + "=true", "--label", labelRole + "=maintenance", "--label", "managed-by=navirack",
		"--restart", "unless-stopped", "--read-only", "--tmpfs", "/tmp:rw,size=8m",
		"--log-opt", "max-size=2m", "--log-opt", "max-file=1",
		"--network", a.ecfg().EdgeNetwork, "--network-alias", maintenanceContainer,
		"-v", filepath.Join(dir, "pages") + ":/pages:ro", "-v", conf + ":/etc/nginx/conf.d/default.conf:ro"}
	args = append(args, limitArgs(0.25, 32, 64)...)
	args = append(args, capArgs(false)...)
	args = append(args, maintenanceImage)
	_, err = a.must(Cmd{Name: "docker", Args: args, Timeout: 10 * time.Minute})
	return err
}

func (a *Agent) stopMaintenanceServer() error {
	st, err := a.inspectContainer(maintenanceContainer)
	if err != nil || !st.Exists {
		return err
	}
	if !st.Managed {
		return fmt.Errorf("isolation: container %s was not created by Navirack, it is left untouched", maintenanceContainer)
	}
	_, err = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", maintenanceContainer}, Timeout: time.Minute})
	return err
}
