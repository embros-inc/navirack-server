package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestSignedCallsOnly(t *testing.T) {
	a, _, _ := newTestAgent(t)
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	token := strings.Repeat("t", 30)
	j, _ := newJoiner(a, "https://panel.example", token)
	if err := j.pin("not-a-key"); err == nil {
		t.Fatal("bad key accepted")
	}
	if err := j.pin(base64.RawURLEncoding.EncodeToString(pub)); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(token))
	mine := hex.EncodeToString(sum[:])
	env := func(to string, at time.Time, ids ...string) (string, string) {
		calls := []map[string]string{}
		for _, id := range ids {
			calls = append(calls, map[string]string{"id": id, "method": "fsList"})
		}
		b, _ := json.Marshal(map[string]interface{}{"to": to, "at": at.UnixMilli(), "calls": calls})
		return string(b), base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, b))
	}
	s, sig := env(mine, time.Now(), "a", "b")
	if c, err := j.verified(s, sig); err != nil || len(c) != 2 {
		t.Fatalf("valid batch: %v %d", err, len(c))
	}
	if c, _ := j.verified(s, sig); len(c) != 0 {
		t.Fatal("replayed calls ran again")
	}
	if _, err := j.verified(s+" ", sig); err == nil {
		t.Fatal("tampered batch accepted")
	}
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	b2 := []byte(s)
	if _, err := j.verified(s, base64.RawURLEncoding.EncodeToString(ed25519.Sign(other, b2))); err == nil {
		t.Fatal("batch signed by another key accepted")
	}
	if _, err := j.verified(env("someone-else", time.Now(), "c")); err == nil {
		t.Fatal("batch for another server accepted")
	}
	if _, err := j.verified(env(mine, time.Now().Add(-10*time.Minute), "d")); err == nil {
		t.Fatal("old batch accepted")
	}
	if _, err := j.verified("", ""); err == nil {
		t.Fatal("unsigned answer accepted")
	}
}
