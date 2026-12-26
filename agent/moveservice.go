package main

// Catalogue services in a transfer to another Navirack server: their volumes travel like the files of a site
// (movesource.go, movedest.go), one volume at a time and with the owners they have: the accounts inside an image are the
// same everywhere. Their domain keeps an answer on the old server meanwhile (relay.go).

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

// engineSvcVolumes names the volumes of a service, those its images declare included.
func (a *Agent) engineSvcVolumes(slug string) ([]string, error) {
	if err := checkSvcSlug(slug); err != nil {
		return nil, err
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "ls", "-q", "--filter", "label=" + labelManaged + "=true", "--filter", "label=" + labelSvc + "=" + slug}, Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	list := []string{}
	for _, v := range strings.Fields(string(out)) {
		if name := strings.TrimPrefix(v, svcVolumeName(slug, "")); name != v && svcVolRe.MatchString(name) {
			list = append(list, name)
		}
	}
	return list, nil
}

// svcVolumePath is the folder of a volume made by Navirack for this service.
func (a *Agent) svcVolumePath(slug, vol string) (string, error) {
	if err := checkSvcSlug(slug); err != nil {
		return "", err
	}
	if !svcVolRe.MatchString(vol) {
		return "", fmt.Errorf("invalid volume name %q", vol)
	}
	n := svcVolumeName(slug, vol)
	if a.labelValue("volume", n, labelSvc) != slug {
		return "", fmt.Errorf("volume %s of the service not found", vol)
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "inspect", "-f", "{{.Mountpoint}}", n}, Timeout: 20 * time.Second})
	if err != nil {
		return "", err
	}
	p := strings.TrimSpace(string(out))
	if !strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("volume %s of the service has no mount point", vol)
	}
	return p, nil
}

// moveRoot is the folder a transfer reads or fills, and the account the files of the sites belong to on this server
// (none for a service). A volume to fill is only touched while no container of the service runs.
func (a *Agent) moveRoot(x *Args, fill bool) (string, int, error) {
	if x.Move.Volume == "" {
		p, err := a.volumePath(x.EnvSlug)
		return p, a.cfg.SiteUID, err
	}
	if fill {
		if err := checkSvcSlug(x.SvcSlug); err != nil {
			return "", 0, err
		}
		if !svcVolRe.MatchString(x.Move.Volume) {
			return "", 0, fmt.Errorf("invalid volume name %q", x.Move.Volume)
		}
		all, err := a.engineSvcStatus(x.SvcSlug)
		if err != nil {
			return "", 0, err
		}
		for _, c := range all {
			if c.State == "running" || c.State == "restarting" || c.State == "paused" {
				return "", 0, errors.New("the service is running: stop it first")
			}
		}
		if err := a.svcEnsureVolume(x.SvcSlug, x.Move.Volume); err != nil {
			return "", 0, err
		}
	}
	p, err := a.svcVolumePath(x.SvcSlug, x.Move.Volume)
	return p, -1, err
}

// engineSvcRoutes answers for the domain of a service that does not run here (maintenance page, relay to its new
// server). Without either, the file goes and the containers' own routes count again.
func (a *Agent) engineSvcRoutes(slug string, domains []string, m middlewares) (routesResult, error) {
	if err := checkSvcSlug(slug); err != nil {
		return routesResult{}, err
	}
	c := a.ecfg()
	if len(domains) > 20 {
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
	if mw.Maintenance == nil && mw.Relay == nil {
		clean = nil
	}
	e := a.engine()
	e.routesMu.Lock()
	defer e.routesMu.Unlock()
	if len(clean) > 0 {
		if err := os.MkdirAll(a.engineDir(slug), 0o700); err != nil {
			return routesResult{}, err
		}
	}
	return routesResult{Applied: true}, a.writeRoutes(slug, runSpec{Domains: clean, Middlewares: mw})
}
