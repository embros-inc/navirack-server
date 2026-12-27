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
	oldAPI, oldStat, oldMounts, oldSwaps, oldApt, oldCoolify := dockerAPI, statDisk, mountInfoFile, swapsFile, aptArchives, coolifyHome
	t.Cleanup(func() {
		dockerAPI, statDisk, mountInfoFile, swapsFile, aptArchives, coolifyHome = oldAPI, oldStat, oldMounts, oldSwaps, oldApt, oldCoolify
	})
	dir := t.TempDir()
	mountInfoFile, swapsFile, aptArchives = filepath.Join(dir, "mounts"), filepath.Join(dir, "swaps"), filepath.Join(dir, "apt")
	coolifyHome = filepath.Join(dir, "coolify")
	os.WriteFile(mountInfoFile, []byte(mounts), 0o644)
	statDisk = func(p string) (diskSpace, error) {
		return diskSpace{Path: p, Total: 100 << 30, Used: 40 << 30, Free: 60 << 30}, nil
	}
	dockerAPI = func(path string, out any) error {
		if path == "/version" {
			return json.Unmarshal([]byte(`{"ApiVersion":"1.57","MinAPIVersion":"1.40"}`), out)
		}
		for k, v := range answers {
			if strings.HasPrefix(strings.TrimPrefix(path, "/v1.51"), k) {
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
			{"Id":"i6","RepoTags":["gsm-site/old:1"],"Labels":null,"Size":0,"SharedSize":0},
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
		// Docker's own cache may be anyone's: shown, not offered.
		if clean["images"] != 700 || clean["tool-containers"] != 300 || clean["build-cache"] != 0 {
			t.Fatalf("coolify %v: %+v", coolify, clean)
		}
		var images int64
		owners := map[string]string{}
		for _, i := range r.Items {
			if strings.HasPrefix(i.Type, "image") {
				images += i.Bytes
				owners[i.Name] = i.Owner
				if i.Name == "gsm-site/old:1" && i.Env != "old" {
					t.Fatalf("site unknown: %+v", i)
				}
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
		fr.docker = imageDocker
		if r, err := a.diskClean([]string{"images", "build-cache", "tool-containers"}); err != nil || len(r.Failed) != 0 {
			t.Fatal(r, err)
		}
		all := ""
		for _, c := range fr.calls {
			all += c.Name + " " + strings.Join(c.Args, " ") + "\n"
		}
		for _, want := range []string{"image ls -q --no-trunc --filter dangling=true --filter label=navirack.managed=true\n", "image rm " + freeImage + "\n", "image rm " + usedImage + "\n", "buildx prune --builder navirack-builder -f\n", "container prune -f --filter label=managed-by=navirack-agent --filter until=1h\n"} {
			if !strings.Contains(all, want) {
				t.Fatalf("missing %q in %s", want, all)
			}
		}
		for _, never := range []string{"image rm " + namedImage, "docker builder prune", "image prune", "image rm -f", "volume", "system prune", " -a", "--all"} {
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
	a.cfg.Engine.Builder = ""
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

var freeImage, usedImage, namedImage = "sha256:" + strings.Repeat("a", 64), "sha256:" + strings.Repeat("b", 64), "sha256:" + strings.Repeat("c", 64)

// imageDocker has three untagged images: one free, one a stopped container was made from, one named since the list.
func imageDocker(c Cmd) (Result, bool) {
	switch j := strings.Join(c.Args, " "); {
	case strings.HasPrefix(j, "image ls"):
		return Result{Stdout: []byte(freeImage + "\n" + usedImage + "\n" + namedImage + "\nnot-an-id\n")}, true
	case strings.HasPrefix(j, "image inspect"):
		if strings.HasSuffix(j, namedImage) {
			return Result{Stdout: []byte("1\n")}, true
		}
		return Result{Stdout: []byte("0\n")}, true
	case j == "image rm "+usedImage:
		return Result{ExitCode: 1, Stderr: []byte("Error response from daemon: conflict: unable to delete bbbb (must be forced) - image is being used by stopped container 1")}, true
	}
	return Result{Stdout: []byte("/var/lib/docker\n")}, true
}

func TestReclaimedMbOfABuildCache(t *testing.T) {
	if got := reclaimedMb("ID\tRECLAIMABLE\tSIZE\nabc \ttrue \t40MB\nTotal:\t420.1MB\n"); got != round1(420.1e6/1048576) {
		t.Fatal(got)
	}
}

func TestAutomaticCleanupKnowsBothBuildersAndSparesCoolify(t *testing.T) {
	for _, how := range []string{"", "container", "folder"} { // its folder alone: a server that only builds for Coolify
		coolify := how != ""
		a, fr := diskTest(t, quickAnswers(how == "container"), oneDisk)
		if how == "folder" {
			os.MkdirAll(coolifyHome, 0o755)
		}
		withDisk(t, 91, 70)
		fr.docker = func(c Cmd) (Result, bool) { return Result{Stdout: []byte("Total:\t100MB\n")}, true }
		if _, err := a.dockerCleanup(80, 48); err != nil {
			t.Fatal(err)
		}
		seen := map[string]bool{}
		for _, c := range fr.calls {
			seen[strings.Join(c.Args, " ")] = true
		}
		if !seen["buildx prune --builder navirack-builder -f --filter until=48h"] || seen["image ls -q --no-trunc --filter dangling=true --filter label=navirack.managed=true"] != coolify || seen["image ls -q --no-trunc --filter dangling=true"] == coolify || seen["builder prune -f --filter until=48h"] == coolify {
			t.Fatalf("coolify %v: %v", coolify, seen)
		}
	}
}

func TestRealPlaceFollowsLinksAndRepeatedMounts(t *testing.T) {
	info := oneDisk +
		"28 25 254:16 / /mnt/data rw - ext4 /dev/vdb rw\n" +
		"29 25 254:16 /docker /var/lib/docker rw - ext4 /dev/vdb rw\n" +
		"30 25 254:0 /srv/x /mnt/bind rw - ext4 /dev/vda1 rw\n"
	disks, points := parseMounts(info), mountPoints(info)
	for p, want := range map[string]string{"/var/lib/docker": "/mnt/data/docker", "/var/lib/docker/volumes/a": "/mnt/data/docker/volumes/a", "/mnt/bind/y": "/srv/x/y", "/var/lib/dockers": "/var/lib/dockers", "/mnt/data/z": "/mnt/data/z"} {
		if got := realPlace(p, points, disks); got != want {
			t.Errorf("%s: %s, want %s", p, got, want)
		}
	}
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "real"), 0o755)
	os.Symlink(filepath.Join(dir, "real"), filepath.Join(dir, "link"))
	if got := realPlace(filepath.Join(dir, "link"), points, disks); got != filepath.Join(dir, "real") {
		t.Error(got)
	}
}

// Backups on a disk of their own, Docker on a data disk, a network share: each thing is counted once, under its name.
func TestFilesPartWithSeveralDisks(t *testing.T) {
	a, fr := diskTest(t, nil, "")
	data := a.cfg.DataDir
	os.WriteFile(mountInfoFile, []byte(oneDisk+
		"27 25 254:32 / "+data+"/backups rw - ext4 /dev/vdc rw\n"+
		"28 25 254:16 / /mnt/data rw - ext4 /dev/vdb rw\n"+
		"29 25 254:16 /docker /var/lib/docker rw - ext4 /dev/vdb rw\n"+
		"30 25 0:44 / /mnt/n[as] rw - nfs4 nas:/x rw\n"), 0o644)
	const gb = "1073741824"
	fr.docker = func(c Cmd) (Result, bool) { return Result{Stdout: []byte("/var/lib/docker\n")}, true }
	fr.du = func(path string) string {
		switch path {
		case "/", "/mnt/data", data, data + "/backups":
			return gb + "\t" + path + "\n"
		}
		return ""
	}
	r, err := a.diskUsage("files")
	if err != nil || len(r.Missed) != 0 {
		t.Fatal(r.Missed, err)
	}
	found := false
	for _, i := range r.Items {
		if i.Name == data+"/backups" {
			found = i.Role == "backups" && i.Owner == "navirack" && i.Disk == data+"/backups"
		}
	}
	if !found {
		t.Fatalf("%+v", r.Items)
	}
	walked := map[string]string{}
	for _, c := range fr.calls {
		if c.Name == "du" {
			walked[c.Args[len(c.Args)-1]] = strings.Join(c.Args, " ")
		}
	}
	old := answers
	answers = func(string, time.Duration) bool { return false }
	defer func() { answers = old }()
	if r, _ := a.diskUsage("files"); len(r.Missed) != 1 || r.Missed[0] != "/" { // the share is dead: only the disk it is on is given up
		t.Fatalf("%v", r.Missed)
	}
	if !strings.Contains(walked["/mnt/data"], "--exclude=/mnt/data/docker ") || !strings.Contains(walked["/"], `--exclude=/mnt/n\[as] `) || !strings.Contains(walked["/"], "--exclude=/var/lib/docker ") {
		t.Fatalf("%v", walked)
	}
}

// Volumes and backups moved to another disk, then mounted or linked back.
func TestFoldersOfOursMovedElsewhereKeepTheirName(t *testing.T) {
	a, fr := diskTest(t, nil, "")
	data, moved := a.cfg.DataDir, t.TempDir()
	os.MkdirAll(filepath.Join(moved, "archives"), 0o755)
	os.MkdirAll(data, 0o755)
	if err := os.Symlink(filepath.Join(moved, "archives"), filepath.Join(data, "archives")); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(mountInfoFile, []byte(oneDisk+
		"28 25 254:16 / /mnt/data rw - ext4 /dev/vdb rw\n"+
		"29 25 254:16 /dvol /var/lib/docker/volumes rw - ext4 /dev/vdb rw\n"+
		"30 25 254:16 /nav "+data+"/backups rw - ext4 /dev/vdb rw\n"+
		"31 25 254:0 /srv/self /srv/self rw - ext4 /dev/vda1 rw\n"), 0o644)
	fr.docker = func(c Cmd) (Result, bool) { return Result{Stdout: []byte("/var/lib/docker\n")}, true }
	fr.du = func(path string) string { return "1073741824\t" + path + "\n" }
	r, err := a.diskUsage("files")
	if err != nil || len(r.Missed) != 0 {
		t.Fatal(r.Missed, err)
	}
	roles := map[string]string{}
	for _, i := range r.Items {
		if i.Owner == "navirack" {
			roles[i.Name] = i.Role
		}
	}
	if roles["/mnt/data/nav"] != "backups" || roles[filepath.Join(moved, "archives")] != "archives" {
		t.Fatalf("%v", roles)
	}
	walked := map[string]string{}
	for _, c := range fr.calls {
		if c.Name == "du" {
			walked[c.Args[len(c.Args)-1]] = strings.Join(c.Args, " ")
		}
	}
	for _, want := range []string{"--exclude=/mnt/data/dvol ", "--exclude=/mnt/data/nav "} {
		if !strings.Contains(walked["/mnt/data"], want) {
			t.Errorf("counted twice: %s", walked["/mnt/data"])
		}
	}
	if strings.Contains(walked["/"], "/srv/self") {
		t.Errorf("counted nowhere: %s", walked["/"])
	}
}

func TestImageRemovalTellsWhenDockerStopsAnswering(t *testing.T) {
	a, fr := diskTest(t, quickAnswers(false), oneDisk)
	fr.docker = func(c Cmd) (Result, bool) {
		if len(c.Args) > 1 && c.Args[1] == "inspect" {
			return Result{ExitCode: 1, Stderr: []byte("Cannot connect to the Docker daemon")}, true
		}
		return imageDocker(c)
	}
	if r, _ := a.diskClean([]string{"images"}); r.Failed["images"] == "" {
		t.Fatal("reported as done")
	}
}
