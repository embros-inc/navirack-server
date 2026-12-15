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
	"os/exec"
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
// signatures (about 1 GB of memory) for the length of one scan and gives everything back when it ends.
// The host's clamscan is used when it is installed (install.sh --with-antivirus); otherwise a throwaway
// container of the official image runs the scan, with its signatures kept in a Docker volume and refreshed
// at most every few hours. Many sites are scanned in a single run, so the signatures load only once.
var (
	clamavImage    = env("AGENT_CLAMAV_IMAGE", "clamav/clamav:stable")
	clamavVolume   = "navirack-clamav-db"
	scanMinMemMb   = 1100 // free memory below which a scan is refused rather than pushing the sites into swap
	hostClamscan   = func() bool { _, err := exec.LookPath("clamscan"); return err == nil }
	freeMemMb      = readFreeMemMb
	freshclamEvery = 6 * time.Hour
)

var clamscanOpts = []string{"-r", "-i", "--no-summary", "--max-filesize=50M", "--max-scansize=200M"}

type scanRoot struct {
	slug string
	host string // directory on the host (to hash the files found)
	seen string // the same directory as clamscan names it (inside the container, or the host path)
}

// scanReport is the result of a scan of several sites: detections by site, and the sites left out.
type scanReport struct {
	Detections map[string][]detection `json:"detections"`
	Skipped    map[string]string      `json:"skipped"`
	Engine     string                 `json:"engine"`
}

// scanMalware scans one site's volume (read-only).
func (a *Agent) scanMalware(slug string) ([]detection, error) {
	if _, err := a.volumePath(slug); err != nil {
		return nil, err
	}
	r, err := a.scanMalwareMany([]string{slug})
	if err != nil {
		return nil, err
	}
	return r.Detections[slug], nil
}

// scanMalwareMany scans the volumes of several sites in one ClamAV run.
func (a *Agent) scanMalwareMany(slugs []string) (*scanReport, error) {
	rep := &scanReport{Detections: map[string][]detection{}, Skipped: map[string]string{}}
	roots := []scanRoot{}
	seen := map[string]bool{}
	for _, s := range slugs {
		if seen[s] {
			continue
		}
		seen[s] = true
		vol, err := a.volumePath(s)
		if err != nil {
			rep.Skipped[s] = err.Error()
			continue
		}
		roots = append(roots, scanRoot{slug: s, host: vol, seen: vol})
	}
	if len(roots) == 0 {
		rep.Engine = "none"
		return rep, nil
	}
	if free := freeMemMb(); free > 0 && free < scanMinMemMb {
		return nil, fmt.Errorf("not enough free memory for the antivirus: %d MB available, about %d MB needed while the signatures are loaded", free, scanMinMemMb)
	}
	var r Result
	var err error
	if hostClamscan() {
		rep.Engine = "host"
		args := append([]string{}, clamscanOpts...)
		for _, x := range roots {
			args = append(args, x.host)
		}
		c := Cmd{Name: "clamscan", Args: args, Timeout: 6 * time.Hour, Background: true}
		// The agent's own service is capped at 96 MB: clamscan, which needs about 1 GB for its signatures,
		// gets a scope of its own (low CPU and I/O weight) instead of being killed inside that limit.
		if sr := termScope(); sr != "" {
			c.Name, c.Args = sr, append([]string{"--scope", "--quiet", "--collect", "-p", "CPUWeight=10", "-p", "IOWeight=10", "clamscan"}, args...)
		}
		r, err = a.run.Run(c)
	} else {
		rep.Engine = "container"
		r, err = a.runClamavContainer(roots)
	}
	if err != nil {
		return nil, err
	}
	if fatal := clamscanFatal(r, roots); fatal != "" {
		return nil, errors.New("clamscan: " + fatal)
	}
	for _, x := range roots {
		rep.Detections[x.slug] = parseClamscan(r.Stdout, x.seen, x.host)
	}
	return rep, nil
}

// runClamavContainer scans the roots in a container removed at the end: volumes mounted read-only, one
// processor at most and a low CPU weight so the sites stay served first. freshclam runs first when the
// signatures are older than freshclamEvery (the image ships a set, copied into the volume on first use).
func (a *Agent) runClamavContainer(roots []scanRoot) (Result, error) {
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
	// A scan left over by a restarted agent would block the name.
	_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", "navirack-antivirus"}, Timeout: 30 * time.Second})
	r, err := a.run.Run(Cmd{Name: "docker", Args: args, Timeout: 6 * time.Hour})
	if err == nil && fresh == "1" && r.ExitCode <= 1 {
		_ = os.MkdirAll(a.cfg.DataDir, 0o755)
		_ = os.WriteFile(stamp, []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0o644)
	}
	if err == nil && r.ExitCode == 125 { // docker itself failed (image pull, mount)
		return r, errors.New("antivirus container: " + strings.TrimSpace(string(r.Stderr)))
	}
	return r, err
}

// clamscanFatal tells a failed scan from one that only met unreadable files: exit 0 (clean) and 1 (found)
// are fine; exit 2 is fatal unless every message names a scanned file (unreadable file, broken link).
// Any other exit (127: clamscan missing, 137: killed for lack of memory) is fatal.
func clamscanFatal(r Result, roots []scanRoot) string {
	if r.ExitCode <= 1 {
		return ""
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
		if r.ExitCode == 137 {
			return "the scan was stopped by the system (out of memory?)"
		}
		return fmt.Sprintf("exit %d: %s", r.ExitCode, strings.TrimSpace(string(r.Stderr)))
	}
	if len(bad) > 5 {
		bad = bad[:5]
	}
	return strings.Join(bad, "; ")
}

// parseClamscan keeps the " FOUND" lines under root (the path clamscan printed) and returns them relative to
// the site, with the SHA-256 of the file read under hostRoot.
func parseClamscan(out []byte, root, hostRoot string) []detection {
	res := []detection{}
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
			continue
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

func readFreeMemMb() int {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	_, free := parseMeminfo(b)
	return free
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
