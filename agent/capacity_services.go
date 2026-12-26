package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Navirack's own services (panel, mail, SFTP, DNS…): their stack files give each a memory ceiling that suits the
// smallest server. Here it grows with the server, and the owner may set it. A ceiling is changed while the service runs.

type sharedService struct {
	Key     string
	Name    string // compose service of Navirack's stack, or name of the container
	MinMb   int    // ceiling of the stack file: what the service needs on the smallest server
	Divisor int    // automatic: the server's memory divided by this
}

var sharedServices = []sharedService{
	{"panel", "panel", 768, 8},
	{"postgres", "postgres", 192, 16},
	{"mail", "stalwart", 512, 8},
	{"mailGateway", "mail-gateway", 96, 32},
	{"webmail", "webmail", 192, 32},
	{"sftp", "sftp", 128, 32},
	{"dns", "pdns", 128, 32},
	{"builder", "buildx_buildkit_navirack-builder0", 2048, 4},
}

type serviceCapacity struct {
	Key     string `json:"key"`
	MinMb   int    `json:"minMb"`
	AutoMb  int    `json:"autoMb"`
	ValueMb int    `json:"valueMb"`
}

func (s sharedService) auto(h capacityHost) int { return max(s.MinMb, h.MemoryMb/s.Divisor) }

func (s sharedService) value(h capacityHost, set map[string]int) int {
	if v := set[s.Key]; v > 0 {
		return v
	}
	return s.auto(h)
}

func validateServices(set map[string]int, h capacityHost) error {
	for k, v := range set {
		var found *sharedService
		for i := range sharedServices {
			if sharedServices[i].Key == k {
				found = &sharedServices[i]
			}
		}
		if found == nil {
			return fmt.Errorf("unknown service: %.40q", k)
		}
		// Never above the server, except for a service whose smallest ceiling is already more than a very small server has.
		if v != 0 && (v < found.MinMb || h.MemoryMb > 0 && v > max(h.MemoryMb, found.MinMb)) {
			return fmt.Errorf("service memory must be between %d MB and the server's memory (%d MB)", found.MinMb, h.MemoryMb)
		}
	}
	return nil
}

type runningService struct {
	id  string
	mem int // ceiling in MB, 0: none
}

// runningServices finds the services installed here, by key. Two docker commands whatever their number: it runs every minute.
func (a *Agent) runningServices() (map[string]runningService, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "--no-trunc", "--format",
		`{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}`}, Timeout: 20 * time.Second})
	if err != nil {
		return nil, err
	}
	found, keys := map[string]runningService{}, map[string]string{}
	args := []string{"inspect", "--type", "container", "-f", "{{.Id}} {{.HostConfig.Memory}}"}
	for _, l := range strings.Split(string(out), "\n") {
		f := strings.Split(l, "\t")
		if len(f) != 4 {
			continue
		}
		for _, s := range sharedServices {
			if f[2] == stackProject && f[3] == s.Name || f[1] == s.Name && s.Key == "builder" {
				keys[f[0]] = s.Key
				args = append(args, f[0])
			}
		}
	}
	if len(keys) == 0 {
		return found, nil
	}
	if out, err = a.must(Cmd{Name: "docker", Args: args, Timeout: 20 * time.Second}); err != nil {
		return nil, err
	}
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		id, m, _ := strings.Cut(l, " ")
		n, err := strconv.ParseInt(strings.TrimSpace(m), 10, 64)
		if err != nil || keys[id] == "" {
			return nil, fmt.Errorf("unexpected answer of docker: %.80q", l)
		}
		found[keys[id]] = runningService{id: id, mem: int(n >> 20)}
	}
	return found, nil
}

// applyServices gives each running service its ceiling. An update of Navirack creates the containers again with the
// ceilings of the stack files: the watch puts these back within a minute.
// keepHigher: as for the shared database, a ceiling raised by hand stays when the service is on automatic.
func (a *Agent) applyServices(h capacityHost, set map[string]int, keepHigher bool) []error {
	running, err := a.runningServices()
	if err != nil {
		return []error{fmt.Errorf("services: %w", err)}
	}
	var problems []error
	for _, s := range sharedServices {
		r, want := running[s.Key], s.value(h, set)
		if r.id == "" || r.mem == want {
			continue
		}
		if keepHigher && set[s.Key] == 0 && (r.mem == 0 || r.mem > want && (h.MemoryMb <= 0 || r.mem <= h.MemoryMb)) {
			continue
		}
		m := strconv.Itoa(want) + "m"
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"update", "--memory", m, "--memory-swap", m, r.id}, Timeout: time.Minute}); err != nil {
			problems = append(problems, fmt.Errorf("%s: %w", s.Key, err))
		}
	}
	return problems
}

func (a *Agent) servicesStatus(h capacityHost, set map[string]int) []serviceCapacity {
	list := []serviceCapacity{}
	running, err := a.runningServices()
	if err != nil {
		return list
	}
	for _, s := range sharedServices {
		if running[s.Key].id != "" {
			list = append(list, serviceCapacity{Key: s.Key, MinMb: s.MinMb, AutoMb: s.auto(h), ValueMb: s.value(h, set)})
		}
	}
	return list
}
