package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func diskTest(t *testing.T, answers map[string]string, mounts string) (*Agent, *fakeRunner) {
	t.Helper()
	a, fr, _ := newTestAgent(t)
	a.cfg.Engine.Builder = "navirack-builder"
	oldAPI, oldStat, oldMounts, oldSwaps, oldApt := dockerAPI, statDisk, mountInfoFile, swapsFile, aptArchives
	t.Cleanup(func() {
		dockerAPI, statDisk, mountInfoFile, swapsFile, aptArchives = oldAPI, oldStat, oldMounts, oldSwaps, oldApt
	})
	dir := t.TempDir()
	mountInfoFile, swapsFile, aptArchives = filepath.Join(dir, "mounts"), filepath.Join(dir, "swaps"), filepath.Join(dir, "apt")
	os.WriteFile(mountInfoFile, []byte(mounts), 0o644)
	statDisk = func(p string) (diskSpace, error) {
		return diskSpace{Path: p, Total: 100 << 30, Used: 40 << 30, Free: 60 << 30}, nil
	}
	dockerAPI = func(path string, out any) error {
		if path == "/version" {
			return json.Unmarshal([]byte(`{"ApiVersion":"1.57","MinAPIVersion":"1.40"}`), out)
		}
		for k, v := range answers {
			if strings.HasPrefix(path, "/v1.51"+k) {
				return json.Unmarshal([]byte(v), out)
			}
		}
		return errors.New("not found")
	}
	return a, fr
}

const oneDisk = "25 1 254:0 / / rw - ext4 /dev/vda1 rw\n"

func TestParseMounts(t *testing.T) {
	got := parseMounts(oneDisk +
		"26 25 0:5 / /proc rw - proc proc rw\n" +
		"27 25 254:0 /srv/x /mnt/bind rw - ext4 /dev/vda1 rw\n" +
		"28 25 254:16 / /mnt/big\\040disk rw shared:1 - xfs /dev/vdb rw\n" +
		"29 25 0:44 / /mnt/nas rw - nfs4 nas:/x rw\n" +
		"30 25 7:1 / /snap/core/1 ro - squashfs /dev/loop1 ro\n" +
		"31 25 0:30 /@a /mnt/a rw - btrfs /dev/vdc rw\n32 25 0:31 /@b /mnt/b rw - btrfs /dev/vdc rw\n")
	if len(got) != 3 || got[0].path != "/" || got[1].path != "/mnt/big disk" || got[2].path != "/mnt/a" || len(got[2].extra) != 1 {
		t.Fatalf("%+v", got)
	}
	for p, want := range map[string]string{"/var/lib": "/", "/mnt/big disk/x": "/mnt/big disk", "/mnt/b/y": "/mnt/a", "/mnt/bigger": "/"} {
		if d := diskOf(got, p); d != want {
			t.Errorf("%s: %s, want %s", p, d, want)
		}
	}
}

func TestSplitFoldersCountsEverythingOnce(t *testing.T) {
	const mb = 1 << 20
	rows := map[string]int64{"/": 1000 * mb, "/usr": 300 * mb, "/usr/share": 200 * mb, "/var": 500 * mb, "/var/log": 100 * mb, "/var/lib": 350 * mb,
		"/var/lib/mysql": 300 * mb, "/var/lib/small": 1 * mb, "/data": 120 * mb, "/data/coolify": 110 * mb, "/tmp": 5 * mb}
	var sum int64
	got := map[string]diskItem{}
	for _, i := range splitFolders(rows, "/") {
		sum += i.Bytes
		got[i.Name] = i
	}
	if sum != rows["/"] {
		t.Fatalf("sum %d, want %d", sum, rows["/"])
	}
	if got["/usr"].Bytes != 300*mb || got["/var/lib"].Bytes != 50*mb || got["/data/coolify"].Owner != "coolify" || got["/var/lib/mysql"].Owner != "system" {
		t.Fatalf("%+v", got)
	}
	if _, ok := got["/usr/share"]; ok {
		t.Fatal("/usr is one line")
	}
}

func quickAnswers(coolify bool) map[string]string {
	name := "blog"
	if coolify {
		name = "coolify-proxy"
	}
	old := time.Now().Add(-2 * time.Hour).Unix()
	b, _ := json.Marshal([]map[string]any{
		{"Id": "c1", "Names": []string{"/navirack-shop"}, "ImageID": "i1", "State": "running", "Labels": map[string]string{"navirack.managed": "true", "navirack.env": "shop"}, "SizeRw": 10},
		{"Id": "c2", "Names": []string{"/" + name}, "ImageID": "i2", "State": "running", "SizeRw": 20},
		{"Id": "c3", "Names": []string{"/x"}, "ImageID": "i1", "State": "exited", "Labels": map[string]string{"managed-by": "navirack-agent"}, "SizeRw": 300, "Created": old},
		{"Id": "c4", "Names": []string{"/y"}, "ImageID": "i1", "State": "exited", "Labels": map[string]string{"managed-by": "navirack-agent"}, "SizeRw": 5000, "Created": time.Now().Unix()},
	})
	return map[string]string{"/containers/json": string(b),
		"/system/df": `{"LayersSize":10000,"Images":[
			{"Id":"i1","RepoTags":["navirack-site/shop:1"],"Labels":{"navirack.managed":"true","coolify.managed":"true"},"Size":3000,"SharedSize":1000},
			{"Id":"i2","RepoTags":["postgres:17"],"Labels":null,"Size":2000,"SharedSize":1000},
			{"Id":"i3","RepoTags":[],"Labels":{"navirack.managed":"true"},"Size":700,"SharedSize":0},
			{"Id":"i4","RepoTags":["<none>:<none>"],"Labels":null,"Size":900,"SharedSize":0},
			{"Id":"i5","RepoTags":["ghcr.io/embros-inc/navirack-server:1.3.0"],"Labels":null,"Size":400,"SharedSize":0}],
			"BuildCache":[{"Size":100,"InUse":false,"Shared":false},{"Size":50,"InUse":true,"Shared":false},{"Size":9000,"InUse":false,"Shared":true}]}`}
}

func TestQuickPartOffersOnlyWhatIsNavirackAndUnused(t *testing.T) {
	for _, coolify := range []bool{false, true} {
		a, _ := diskTest(t, quickAnswers(coolify), oneDisk)
		r, err := a.diskUsage("quick")
		if err != nil || len(r.Missed) != 0 {
			t.Fatalf("%+v %v", r.Missed, err)
		}
		clean := map[string]int64{}
		for _, c := range r.Cleanable {
			clean[c.Key] = c.Bytes
		}
		cache := int64(100)
		if coolify {
			cache = 0 // Coolify builds with the same cache: shown, not offered
		}
		if clean["images"] != 700 || clean["tool-containers"] != 300 || clean["build-cache"] != cache {
			t.Fatalf("coolify %v: %+v", coolify, clean)
		}
		var images int64
		owners := map[string]string{}
		for _, i := range r.Items {
			if strings.HasPrefix(i.Type, "image") {
				images += i.Bytes
				owners[i.Name] = i.Owner
			}
		}
		if images != 10000 {
			t.Fatalf("images add up to %d", images)
		}
		want := "other"
		if coolify {
			want = "coolify"
		}
		if owners["postgres:17"] != want || owners["navirack-site/shop:1"] != "navirack" || owners["ghcr.io/embros-inc/navirack-server:1.3.0"] != "navirack" || owners["i4"] != "other" {
			t.Fatalf("%+v", owners)
		}
	}
}

func TestDiskCleanNeverTouchesCoolifyNorVolumes(t *testing.T) {
	for _, coolify := range []bool{false, true} {
		a, fr := diskTest(t, quickAnswers(coolify), oneDisk)
		fr.docker = func(c Cmd) (Result, bool) { return Result{Stdout: []byte("/var/lib/docker\n")}, true }
		if _, err := a.diskClean([]string{"images", "build-cache", "tool-containers"}); err != nil {
			t.Fatal(err)
		}
		all := ""
		for _, c := range fr.calls {
			all += c.Name + " " + strings.Join(c.Args, " ") + "\n"
		}
		for _, want := range []string{"image prune -f --filter label=navirack.managed=true\n", "buildx prune --builder navirack-builder -f\n", "container prune -f --filter label=managed-by=navirack-agent --filter until=1h\n"} {
			if !strings.Contains(all, want) {
				t.Fatalf("missing %q in %s", want, all)
			}
		}
		if strings.Contains(all, "docker builder prune") == coolify {
			t.Fatalf("coolify %v: %s", coolify, all)
		}
		for _, never := range []string{"volume", "system prune", " -a", "--all"} {
			if strings.Contains(all, never) {
				t.Fatalf("%q in %s", never, all)
			}
		}
	}
	a, _ := diskTest(t, nil, oneDisk)
	if _, err := a.diskClean([]string{"volumes"}); err == nil {
		t.Fatal("unknown item accepted")
	}
	// Docker does not say whether Coolify is there: its cache is left alone.
	a, fr := diskTest(t, nil, oneDisk)
	fr.docker = func(c Cmd) (Result, bool) { return Result{Stdout: []byte("/var/lib/docker\n")}, true }
	r, _ := a.diskClean([]string{"build-cache"})
	if r.Failed["build-cache"] == "" {
		t.Fatal("the failure must be told")
	}
	for _, c := range fr.calls {
		if c.Name == "docker" && c.Args[0] == "builder" {
			t.Fatal("default cache emptied without knowing whose it is")
		}
	}
}

func TestReclaimedMbOfABuildCache(t *testing.T) {
	if got := reclaimedMb("ID\tRECLAIMABLE\tSIZE\nabc \ttrue \t40MB\nTotal:\t420.1MB\n"); got != round1(420.1e6/1048576) {
		t.Fatal(got)
	}
}

func TestAutomaticCleanupKnowsBothBuildersAndSparesCoolify(t *testing.T) {
	for _, coolify := range []bool{false, true} {
		a, fr := diskTest(t, quickAnswers(coolify), oneDisk)
		withDisk(t, 91, 70)
		fr.docker = func(c Cmd) (Result, bool) { return Result{Stdout: []byte("Total:\t100MB\n")}, true }
		if _, err := a.dockerCleanup(80, 48); err != nil {
			t.Fatal(err)
		}
		seen := map[string]bool{}
		for _, c := range fr.calls {
			seen[strings.Join(c.Args, " ")] = true
		}
		if !seen["buildx prune --builder navirack-builder -f --filter until=48h"] || !seen["image prune -f --filter label=navirack.managed=true"] || seen["builder prune -f --filter until=48h"] == coolify {
			t.Fatalf("coolify %v: %v", coolify, seen)
		}
	}
}
