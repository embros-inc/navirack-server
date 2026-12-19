package main

// Private container registries: credentials for the images a build pulls (FROM of a ready-made image, of an inline
// or project Dockerfile). They go to a private temporary Docker configuration used by this build only, then removed;
// they never reach the build context, the image or the log.

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type registryAuth struct {
	// Host: registry host (and port), e.g. ghcr.io or registry.example.com:5000; docker.io for Docker Hub.
	Host     string `json:"host"`
	Username string `json:"username"`
	Password string `json:"password"`
}

var registryHostRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[0-9]{1,5})?$`)

func (r registryAuth) validate() error {
	if !registryHostRe.MatchString(r.Host) {
		return errors.New("invalid registry host")
	}
	if r.Username == "" || len(r.Username) > 200 || !noControl(r.Username) || strings.Contains(r.Username, ":") {
		return errors.New("invalid registry user name")
	}
	if r.Password == "" || len(r.Password) > 4096 || !noControl(r.Password) {
		return errors.New("invalid registry password")
	}
	return nil
}

// dockerAuthKey: the key Docker uses for a registry in config.json (Docker Hub keeps its historical address).
func dockerAuthKey(host string) string {
	if host == "docker.io" || host == "index.docker.io" || host == "registry-1.docker.io" {
		return "https://index.docker.io/v1/"
	}
	return host
}

// registryEnv: environment of the build command. Without credentials, nothing changes. With some, DOCKER_CONFIG
// points to a private temporary folder holding only these credentials; the user's buildx builders and contexts
// stay reachable through links, so a dedicated builder (AGENT_BUILDER) keeps working.
func registryEnv(auths []registryAuth) ([]string, func(), error) {
	if len(auths) == 0 {
		return nil, func() {}, nil
	}
	dir, err := os.MkdirTemp("", "navirack-registry-")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { _ = os.RemoveAll(dir) }
	cfg := map[string]map[string]map[string]string{"auths": {}}
	for _, a := range auths {
		cfg["auths"][dockerAuthKey(a.Host)] = map[string]string{"auth": base64.StdEncoding.EncodeToString([]byte(a.Username + ":" + a.Password))}
	}
	b, _ := json.Marshal(cfg)
	if err := os.WriteFile(filepath.Join(dir, "config.json"), b, 0o600); err != nil {
		cleanup()
		return nil, nil, err
	}
	base := os.Getenv("DOCKER_CONFIG")
	if base == "" {
		if home, err := os.UserHomeDir(); err == nil {
			base = filepath.Join(home, ".docker")
		}
	}
	for _, sub := range []string{"buildx", "contexts", "cli-plugins"} {
		if base != "" {
			if _, err := os.Stat(filepath.Join(base, sub)); err == nil {
				_ = os.Symlink(filepath.Join(base, sub), filepath.Join(dir, sub))
			}
		}
	}
	return []string{"DOCKER_CONFIG=" + dir}, cleanup, nil
}
