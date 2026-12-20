package main

import "testing"

// Attack probe: a customer's Dockerfile naming its own BuildKit frontend image (code run inside the builder).
func TestCheckFrontend(t *testing.T) {
	refused := []string{
		"# syntax=attacker/evil:latest\nFROM alpine\n",
		"#syntax=ghcr.io/x/frontend\nFROM alpine\n",
		"\ufeff# SYNTAX = docker/dockerfile-upstream:master\nFROM alpine\n",
		"\n\n# escape=`\n#   syntax=evil.example/fe@sha256:aaaa\nFROM alpine\n",
		"# syntax=docker/dockerfile:1@sha256:zz\nFROM alpine\n",
	}
	for _, df := range refused {
		if err := checkFrontend(df); err == nil {
			t.Fatalf("accepted: %q", df)
		}
	}
	allowed := []string{
		"FROM alpine\n",
		"# syntax=docker/dockerfile:1\nFROM alpine\n",
		"# syntax=docker.io/docker/dockerfile:1.7-labs\nFROM alpine\n",
		"# a comment\n# syntax=docker/dockerfile@sha256:" + "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" + "\nFROM alpine\n",
		"FROM alpine\n# syntax=evil/fe\n", // after the first instruction it is an ordinary comment
	}
	for _, df := range allowed {
		if err := checkFrontend(df); err != nil {
			t.Fatalf("refused %q: %v", df, err)
		}
	}
}
