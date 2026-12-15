package main

import (
	"bufio"
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// deriveKey: the "gsm-agent:" label is a fixed derivation constant from before the rename, kept so that the
// files already in quarantine stay readable. It never appears outside this computation.
func deriveKey(s string) []byte {
	h := sha256.Sum256([]byte("gsm-agent:" + s))
	return h[:]
}

type detection struct {
	Path      string `json:"path"`
	Signature string `json:"signature"`
	Sha256    string `json:"sha256"`
}

// scanMalware runs ClamAV on the volume (read-only) and returns the infected files with their
// path relative to the site.
func (a *Agent) scanMalware(slug string) ([]detection, error) {
	vol, err := a.volumePath(slug)
	if err != nil {
		return nil, err
	}
	out, err := a.clamscan([]string{vol})
	if err != nil {
		return nil, err
	}
	return parseClamscan(out, vol), nil
}

type manyScan struct {
	Results map[string][]detection `json:"results"` // by environment slug
	Skipped map[string]string      `json:"skipped"` // environment slug → why it was not scanned
}

// scanMalwareMany scans several environments of this server in one ClamAV run: the signatures (about 1 GB in
// memory, a minute to load) are loaded once for the whole server instead of once per site.
func (a *Agent) scanMalwareMany(slugs []string) (manyScan, error) {
	res := manyScan{Results: map[string][]detection{}, Skipped: map[string]string{}}
	roots := map[string]string{}
	paths := []string{}
	for _, s := range slugs {
		if err := a.ensureMigrated(s); err != nil {
			res.Skipped[s] = err.Error()
			continue
		}
		vol, err := a.volumePath(s)
		if err != nil {
			res.Skipped[s] = err.Error()
			continue
		}
		roots[s] = vol
		paths = append(paths, vol)
	}
	if len(paths) == 0 {
		return res, nil
	}
	out, err := a.clamscan(paths)
	if err != nil {
		return res, err
	}
	for s, vol := range roots {
		res.Results[s] = parseClamscan(out, vol)
	}
	return res, nil
}

// clamscanMinMB is the memory a scan needs free: ClamAV holds its whole signature database in memory.
const clamscanMinMB = 1100

var errClamKilled = errors.New("the antivirus stopped before the end: probably not enough memory for its signatures (about 1.1 GB)")

var errNoSignatures = errors.New("ClamAV has no signatures yet: switch the antivirus on under Servers > this server > Security tools, then start the scan again")

var errAntivirusOff = errors.New("The antivirus is switched off on this server: switch it on under Servers > this server > Security tools")
var errNoClamAV = errors.New("ClamAV is not installed on this server: install it under Servers > this server > Security tools, then start the scan again")

// clamscan runs ClamAV over the paths, in a scope of its own (its memory far exceeds the agent's limit), at
// the lowest priority. Exit 0 is clean and 1 is infected files found; anything else is an error.
func (a *Agent) clamscan(paths []string) ([]byte, error) {
	if _, err := lookPath("clamscan"); err != nil {
		return nil, errNoClamAV
	}
	if fileExists(a.antivirusOff()) {
		return nil, errAntivirusOff
	}
	if avail := memAvailableMB(); avail > 0 && avail < clamscanMinMB {
		return nil, fmt.Errorf("not enough free memory for the antivirus: %d MB available, about %d MB needed to load the signatures; try again when the server is less busy", avail, clamscanMinMB)
	}
	args := append([]string{"-r", "-i", "--no-summary", "--max-filesize=50M", "--max-scansize=200M"}, paths...)
	r, err := a.run.Run(Cmd{Name: "clamscan", Args: args, Timeout: 3 * time.Hour, Background: true})
	if err != nil {
		return nil, err
	}
	if r.ExitCode > 1 || r.ExitCode < 0 {
		msg := strings.TrimSpace(string(r.Stderr))
		switch {
		case strings.Contains(msg, "No supported database files found") || strings.Contains(msg, "cl_load"):
			return nil, errNoSignatures
		case r.ExitCode < 0 || msg == "":
			// Killed by a signal: the kernel's out-of-memory killer, most of the time.
			return nil, errClamKilled
		}
		if len(msg) > 600 {
			msg = msg[len(msg)-600:]
		}
		return nil, errors.New("clamscan: " + msg)
	}
	return r.Stdout, nil
}

// memAvailableMB reads MemAvailable from /proc/meminfo (0 when unknown).
func memAvailableMB() int {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "MemAvailable:") {
			var kb int
			fmt.Sscanf(strings.TrimSpace(strings.TrimPrefix(l, "MemAvailable:")), "%d", &kb)
			return kb / 1024
		}
	}
	return 0
}

func parseClamscan(out []byte, root string) []detection {
	res := []detection{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasSuffix(line, " FOUND") {
			continue
		}
		i := strings.LastIndex(line, ": ")
		if i < 0 {
			continue
		}
		full := line[:i]
		if full != root && !strings.HasPrefix(full, strings.TrimSuffix(root, "/")+"/") {
			continue // another site of the same run
		}
		sig := strings.TrimSuffix(line[i+2:], " FOUND")
		rel := "/" + strings.TrimPrefix(strings.TrimPrefix(full, root), "/")
		sum := ""
		if b, err := os.ReadFile(full); err == nil {
			h := sha256.Sum256(b)
			sum = hex.EncodeToString(h[:])
		}
		res = append(res, detection{Path: rel, Signature: sig, Sha256: sum})
	}
	return res
}

// quarantine moves a file out of the served tree into encrypted storage (AES-256-GCM).
func (a *Agent) quarantine(slug, p string) (string, error) {
	vol, err := a.volumePath(slug)
	if err != nil {
		return "", err
	}
	data, err := fsRead(vol, p, 200<<20)
	if err != nil {
		return "", err
	}
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	ref := hex.EncodeToString(id)
	enc, err := seal(a.cfg.QuarantineKey, data)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(a.cfg.DataDir, "quarantine")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dir, ref+".bin"), enc, 0o600); err != nil {
		return "", err
	}
	full, _ := resolve(vol, p)
	if err := os.Remove(full); err != nil {
		return "", err
	}
	return ref, nil
}

func (a *Agent) restoreQuarantined(slug, ref, p string) error {
	if !regexpHex.MatchString(ref) {
		return errors.New("invalid quarantine reference")
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return err
	}
	enc, err := os.ReadFile(filepath.Join(a.cfg.DataDir, "quarantine", ref+".bin"))
	if err != nil {
		return err
	}
	data, err := open(a.cfg.QuarantineKey, enc)
	if err != nil {
		return err
	}
	if err := fsWrite(vol, p, data, a.cfg.SiteUID); err != nil {
		return err
	}
	return os.Remove(filepath.Join(a.cfg.DataDir, "quarantine", ref+".bin"))
}

func seal(key, plain []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	_, _ = rand.Read(nonce)
	return gcm.Seal(nonce, nonce, plain, nil), nil
}

func open(key, enc []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(enc) < gcm.NonceSize() {
		return nil, errors.New("corrupted quarantine file")
	}
	return gcm.Open(nil, enc[:gcm.NonceSize()], enc[gcm.NonceSize():], nil)
}
