package main

import "testing"

func TestCheckNoSiteImage(t *testing.T) {
	refused := []string{
		"FROM navirack-site/acme-production:j0000000001-abcdef",
		"FROM node:22\nCOPY --from=navirack-site/acme-production:j1-a /app /app",
		"FROM node:22\nRUN --mount=type=bind,from=NAVIRACK-SITE/x:y,target=/s cp -r /s /app",
		"FROM --platform=linux/amd64 gsm-site/old:1",
	}
	for _, df := range refused {
		if checkNoSiteImage(df) == nil {
			t.Errorf("accepted: %q", df)
		}
	}
	allowed := []string{
		"FROM node:22-alpine\nRUN npm ci",
		"# FROM navirack-site/x:y in a comment\nFROM php:8.4-apache",
		"FROM ghcr.io/acme/navirack-sites:1",
		"FROM registry.example.com/team/my-navirack-site/app:2",
	}
	for _, df := range allowed {
		if err := checkNoSiteImage(df); err != nil {
			t.Errorf("refused %q: %v", df, err)
		}
	}
}
