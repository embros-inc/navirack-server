package main

import (
	"os"
	"strings"
)

// Before the product was renamed Navirack, its settings were named GSM_*. A server installed earlier may
// still hold them (agent.env of a secondary server is only rewritten when it joins again): each one is read
// under its current NAVIRACK_* name unless that name is already set.
const legacyEnvPrefix = "GSM_"

// legacyProxyMode is the former value of AGENT_PROXY_MODE for Navirack's own proxy (now "navirack").
const legacyProxyMode = "gsm"

func adoptLegacyEnv() {
	for _, kv := range os.Environ() {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || !strings.HasPrefix(k, legacyEnvPrefix) {
			continue
		}
		name := "NAVIRACK_" + strings.TrimPrefix(k, legacyEnvPrefix)
		if _, set := os.LookupEnv(name); !set {
			_ = os.Setenv(name, v)
		}
	}
}

// legacyImageRepo: repository of the site images built before the rename. They stay usable for rollbacks and are
// pruned like the others.
const legacyImageRepo = "gsm-site/"
