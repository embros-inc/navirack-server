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

// Antivirus scans run on demand (button or nightly schedule), never as a resident daemon: ClamAV loads its
// signatures (about 1 GB of memory) for the length of one scan and gives everything back when it ends. The host's
// clamscan is used when installed (install.sh --with-antivirus, navirack antivirus enable); otherwise a throwaway
// container of the official image runs it, its signatures kept in a Docker volume and refreshed every few hours.

// scanMalware runs ClamAV on the volume (read-only) and returns the infected files with their
// path relative to the site.
func (a *Agent) scanMalware(slug string) ([]detection, error) {
	vol, err := a.volumePath(slug)
	if err != nil {
		return nil, err
	}
	roots := []scanRoot{{slug: slug, host: vol, seen: vol}}
	out, err := a.clamscan(roots)
	if err != nil {
		return nil, err
	}
	return parseClamscan(out, roots[0].seen, vol), nil
}

type manyScan struct {
	Results map[string][]detection `json:"results"` // by environment slug
	Skipped map[string]string      `json:"skipped"` // environment slug → why it was not scanned
}

type scanRoot struct {
	slug string
	host string // the volume's directory on the host (to hash the files found)
	seen string // the same directory as clamscan names it (the host path, or its mount in the container)
}

// scanMalwareMany scans several environments of this server in one ClamAV run: the signatures (about 1 GB in
// memory, a minute to load) are loaded once for the whole server instead of once per site.
func (a *Agent) scanMalwareMany(slugs []string) (manyScan, error) {
	res := manyScan{Results: map[string][]detection{}, Skipped: map[string]string{}}
	roots := []scanRoot{}
	for _, s := range slugs {
		if _, dup := res.Skipped[s]; dup {
			continue
		}
		if err := a.ensureMigrated(s); err != nil {
			res.Skipped[s] = err.Error()
			continue
		}
		vol, err := a.volumePath(s)
		if err != nil {
			res.Skipped[s] = err.Error()
			continue
		}
		roots = append(roots, scanRoot{slug: s, host: vol, seen: vol})
	}
	if len(roots) == 0 {
		return res, nil
	}
	out, err := a.clamscan(roots)
	if err != nil {
		return res, err
	}
	for _, x := range roots {
		res.Results[x.slug] = parseClamscan(out, x.seen, x.host)
	}
	return res, nil
}

// clamscanMinMB is the memory a scan needs free: ClamAV holds its whole signature database in memory.
const clamscanMinMB = 1100

var (
	clamavImage    = env("AGENT_CLAMAV_IMAGE", "clamav/clamav:stable")
	clamavVolume   = "navirack-clamav-db"
	freshclamEvery = 6 * time.Hour
	clamscanOpts   = []string{"-r", "-i", "--no-summary", "--max-filesize=50M", "--max-scansize=200M"}
)

var errClamKilled = errors.New("the antivirus stopped before the end: probably not enough memory for its signatures (about 1.1 GB)")

var errNoSignatures = errors.New("ClamAV has no signatures yet: switch the antivirus on under Servers > this server > Security tools, then start the scan again")

var errAntivirusOff = errors.New("The antivirus is switched off on this server: switch it on under Servers > this server > Security tools")

// clamscan runs ClamAV over the roots at the lowest priority: the host's clamscan in a scope of its own (its
// memory far exceeds the agent's limit), else a throwaway container. Exit 0 is clean and 1 is infected files found.
func (a *Agent) clamscan(roots []scanRoot) ([]byte, error) {
	if fileExists(a.antivirusOff()) {
		return nil, errAntivirusOff
	}
	if avail := memAvailableMB(); avail > 0 && avail < clamscanMinMB {
		return nil, fmt.Errorf("not enough free memory for the antivirus: %d MB available, about %d MB needed to load the signatures; try again when the server is less busy", avail, clamscanMinMB)
	}
	var r Result
	var err error
	if _, lerr := lookPath("clamscan"); lerr == nil {
		args := append([]string{}, clamscanOpts...)
		for _, x := range roots {
			args = append(args, x.host)
		}
		r, err = a.run.Run(Cmd{Name: "clamscan", Args: args, Timeout: 6 * time.Hour, Background: true})
	} else {
		r, err = a.clamavContainer(roots)
	}
	if err != nil {
		return nil, err
	}
	if msg := clamscanFatal(r, roots); msg != "" {
		switch {
		case strings.Contains(msg, "No supported database files found") || strings.Contains(msg, "cl_load"):
			return nil, errNoSignatures
		case msg == "killed":
			return nil, errClamKilled
		}
		return nil, errors.New("clamscan: " + msg)
	}
	return r.Stdout, nil
}

// clamavContainer scans the roots in a container removed at the end: volumes mounted read-only, one processor at
// most and a low CPU weight so the sites stay served first. freshclam runs first when the signatures are older
// than freshclamEvery (the image ships a set, copied into the volume on first use).
func (a *Agent) clamavContainer(roots []scanRoot) (Result, error) {
	stamp := filepath.Join(a.cfg.DataDir, "clamav-updated")
	fresh := "0"
	if st, err := os.Stat(stamp); err != nil || time.Since(st.ModTime()) > freshclamEvery {
		fresh = "1"
	}
	args := []string{"run", "--rm", "--name", "navirack-antivirus", "--label", "navirack.role=antivirus",
		"--cpus", "1", "--cpu-shares", "128", "--security-opt", "no-new-privileges",
		"-e", "FRESH=" + fresh, "-v", clamavVolume + ":/var/lib/clamav"}
	for i := range roots {
		roots[i].seen = "/scan/" + roots[i].slug
		args = append(args, "-v", roots[i].host+":"+roots[i].seen+":ro")
	}
	script := `[ "$FRESH" = 1 ] && { freshclam --stdout --quiet >&2 || echo "freshclam failed: scanning with the signatures in place" >&2; }; exec clamscan ` + strings.Join(clamscanOpts, " ") + ` /scan`
	args = append(args, "--entrypoint", "sh", clamavImage, "-c", script)
	// A scan left over by a restarted agent would hold the name.
	_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", "navirack-antivirus"}, Timeout: 30 * time.Second})
	// The docker client (pulling the image the first time) stays out of the agent's memory limit too.
	r, err := a.run.Run(Cmd{Name: "docker", Args: args, Timeout: 6 * time.Hour, OwnScope: true})
	if err == nil && fresh == "1" && r.ExitCode >= 0 && r.ExitCode <= 1 {
		_ = os.WriteFile(stamp, []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0o644)
	}
	if err == nil && r.ExitCode == 125 { // docker itself failed (image pull, mount)
		return r, errors.New("antivirus container: " + strings.TrimSpace(string(r.Stderr)))
	}
	return r, err
}

// clamscanFatal tells a failed scan from one that only met unreadable files: exit 0 (clean) and 1 (found) are
// fine; exit 2 is fatal unless every message names a scanned file (unreadable file, broken link). A signal
// (-1) or 137 means the process was killed ("killed"); any other exit is fatal.
func clamscanFatal(r Result, roots []scanRoot) string {
	if r.ExitCode == 0 || r.ExitCode == 1 {
		return ""
	}
	if r.ExitCode < 0 || r.ExitCode == 137 {
		return "killed"
	}
	bad := []string{}
	for _, line := range strings.Split(strings.TrimSpace(string(r.Stderr)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "freshclam failed") || strings.Contains(strings.ToLower(line), "warning") {
			continue
		}
		aboutFile := false
		for _, x := range roots {
			if strings.Contains(line, x.seen+"/") {
				aboutFile = true
				break
			}
		}
		if !aboutFile {
			bad = append(bad, line)
		}
	}
	if len(bad) == 0 {
		if r.ExitCode == 2 {
			return ""
		}
		return fmt.Sprintf("exit %d", r.ExitCode)
	}
	if len(bad) > 5 {
		bad = bad[:5]
	}
	msg := strings.Join(bad, "; ")
	if len(msg) > 600 {
		msg = msg[:600]
	}
	return msg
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

// parseClamscan keeps the " FOUND" lines under root (the path clamscan printed) and returns them relative to
// the site, with the SHA-256 of the file read under hostRoot.
func parseClamscan(out []byte, root, hostRoot string) []detection {
	res := []detection{}
	root = strings.TrimSuffix(root, "/")
	sc := bufio.NewScanner(bytes.NewReader(out))
	sc.Buffer(make([]byte, 64<<10), 1<<20)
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
		if full != root && !strings.HasPrefix(full, root+"/") {
			continue // another site of the same run
		}
		sig := strings.TrimSuffix(line[i+2:], " FOUND")
		rel := "/" + strings.TrimPrefix(strings.TrimPrefix(full, root), "/")
		sum := ""
		if b, err := os.ReadFile(filepath.Join(hostRoot, rel)); err == nil {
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
