package main

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRegistryEnvWritesPrivateConfigAndCleansUp(t *testing.T) {
	t.Setenv("DOCKER_CONFIG", t.TempDir())
	_ = os.MkdirAll(filepath.Join(os.Getenv("DOCKER_CONFIG"), "buildx"), 0o700)
	env, cleanup, err := registryEnv([]registryAuth{{Host: "ghcr.io", Username: "bot", Password: "s3cret"}, {Host: "docker.io", Username: "me", Password: "pw"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(env) != 1 || !strings.HasPrefix(env[0], "DOCKER_CONFIG=") {
		t.Fatalf("env %v", env)
	}
	dir := strings.TrimPrefix(env[0], "DOCKER_CONFIG=")
	st, err := os.Stat(filepath.Join(dir, "config.json"))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("config.json %v %v", st, err)
	}
	var cfg struct {
		Auths map[string]struct{ Auth string } `json:"auths"`
	}
	b, _ := os.ReadFile(filepath.Join(dir, "config.json"))
	if err := json.Unmarshal(b, &cfg); err != nil {
		t.Fatal(err)
	}
	if got, _ := base64.StdEncoding.DecodeString(cfg.Auths["ghcr.io"].Auth); string(got) != "bot:s3cret" {
		t.Fatalf("ghcr auth %q", got)
	}
	if _, ok := cfg.Auths["https://index.docker.io/v1/"]; !ok {
		t.Fatalf("docker hub key missing: %v", cfg.Auths)
	}
	if _, err := os.Lstat(filepath.Join(dir, "buildx")); err != nil {
		t.Fatalf("buildx builders not linked: %v", err)
	}
	cleanup()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("temporary config left behind")
	}
}

func TestRegistryEnvWithoutCredentialsChangesNothing(t *testing.T) {
	env, cleanup, err := registryEnv(nil)
	if err != nil || env != nil {
		t.Fatalf("%v %v", env, err)
	}
	cleanup()
}

func TestSpecRejectsBadRegistries(t *testing.T) {
	for _, reg := range []registryAuth{
		{Host: "-ghcr.io", Username: "u", Password: "p"},
		{Host: "ghcr.io/path", Username: "u", Password: "p"},
		{Host: "ghcr.io", Username: "a:b", Password: "p"},
		{Host: "ghcr.io", Username: "u", Password: "p\nq"},
		{Host: "ghcr.io", Username: "u", Password: ""},
	} {
		s := validSpec()
		s.Registries = []registryAuth{reg}
		if _, err := s.validate(EngineConfig{}.withDefaults(), "boutique", "/var/www/html"); err == nil {
			t.Fatalf("accepted %+v", reg)
		}
	}
	s := validSpec()
	s.Registries = []registryAuth{{Host: "registry.example.com:5000", Username: "ci", Password: "tok"}}
	if _, err := s.validate(EngineConfig{}.withDefaults(), "boutique", "/var/www/html"); err != nil {
		t.Fatal(err)
	}
}
