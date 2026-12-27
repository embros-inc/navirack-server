package main

// What takes the room on the server's disks, and the few things that can be deleted without losing anything.
//
// Measured only on request, in three parts so that the panel can say where it is at:
//   quick    images, build cache, containers and their logs, downloaded packages: Docker knows most of it already;
//   volumes  the files of the sites, applications and databases, one volume after the other;
//   files    the rest of the disks, in a single pass that leaves out what the other parts count.
// Every walk runs at the lowest priority (Background). Sizes are the room really taken on the disk.
//
// diskClean only removes what is made again by itself: untagged images of Navirack, build cache, tool containers left
// stopped, packages already installed. What belongs to other software (Coolify…) is shown and never removed.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type diskSpace struct {
	Path  string `json:"path"` // where it is mounted
	Total int64  `json:"total"`
	Used  int64  `json:"used"`
	Free  int64  `json:"free"`
}

type diskItem struct {
	Type  string `json:"type"`  // image, image-shared, build-cache, container, log, volume, database, path, swap
	Owner string `json:"owner"` // navirack, coolify, other, system
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
	Disk  string `json:"disk"`
	Env   string `json:"env,omitempty"` // environment or application it belongs to
	Svc   string `json:"svc,omitempty"`
	Role  string `json:"role,omitempty"`
	InUse bool   `json:"inUse"`
}

// diskClean keys; the panel words them.
const (
	cleanImages   = "images"
	cleanCache    = "build-cache"
	cleanTools    = "tool-containers"
	cleanPackages = "packages"
)

type cleanable struct {
	Key   string `json:"key"`
	Bytes int64  `json:"bytes"`
	Count int    `json:"count"`
}

type diskPart struct {
	Disks     []diskSpace `json:"disks"`
	Items     []diskItem  `json:"items"`
	Cleanable []cleanable `json:"cleanable"`
	Missed    []string    `json:"missed"` // what could not be measured
}

const (
	smallPath  = 20 << 20 // folders under this are counted with their parent
	packageDir = "/var/cache/apt/archives"
	coolifyDir = "/data/coolify"
)

var (
	mountInfoFile = "/proc/self/mountinfo" // overridden in tests
	swapsFile     = "/proc/swaps"
	aptArchives   = packageDir
	coolifyHome   = coolifyDir
	containerdDir = "/var/lib/containerd"
)

// ---------------------------------------------------------------------------------------------------- disks

type mountedDisk struct {
	path  string
	root  string // folder of the disk mounted there: "/", or a subvolume
	src   string
	extra []string // subvolumes of the same disk mounted elsewhere (btrfs)
}

var diskTypes = map[string]bool{"ext2": true, "ext3": true, "ext4": true, "xfs": true, "btrfs": true, "zfs": true, "f2fs": true, "jfs": true}

var mountUnescape = strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)

// parseMounts keeps the real disks of the machine: no network share, no memory, no folder mounted a second time.
func parseMounts(info string) []mountedDisk {
	var list []mountedDisk
	at := map[string]int{}
	for _, line := range strings.Split(info, "\n") {
		left, right, ok := strings.Cut(line, " - ")
		l, r := strings.Fields(left), strings.Fields(right)
		if !ok || len(l) < 6 || len(r) < 2 {
			continue
		}
		root, path, kind, source := mountUnescape.Replace(l[3]), mountUnescape.Replace(l[4]), r[0], r[1]
		if path != "/" && (!diskTypes[kind] || root != "/" && kind != "btrfs") {
			continue
		}
		if i, seen := at[source]; seen {
			if kind == "btrfs" && path != list[i].path {
				list[i].extra = append(list[i].extra, path)
			}
			continue
		}
		at[source] = len(list)
		list = append(list, mountedDisk{path: path, root: root, src: source})
	}
	return list
}

type mountPoint struct{ root, path, kind, src string }

// mountPoints lists every mount, the last one covering the others.
func mountPoints(info string) []mountPoint {
	var list []mountPoint
	for _, line := range strings.Split(info, "\n") {
		left, right, ok := strings.Cut(line, " - ")
		l, r := strings.Fields(left), strings.Fields(right)
		if ok && len(l) >= 6 && len(r) >= 2 {
			list = append(list, mountPoint{mountUnescape.Replace(l[3]), mountUnescape.Replace(l[4]), r[0], r[1]})
		}
	}
	return list
}

func under(path, folder string) bool {
	return folder == "/" || path == folder || strings.HasPrefix(path, folder+"/")
}

func mountedOnItself(m mountPoint, disks []mountedDisk) bool {
	for _, d := range disks {
		if d.src == m.src && d.path != m.path && under(m.root, d.root) && filepath.Join(d.path, strings.TrimPrefix(m.root, d.root)) == m.path {
			return true
		}
	}
	return false
}

// realPlace is where a folder really is: links followed, and a folder of a disk mounted a second time elsewhere
// (/mnt/data/docker on /var/lib/docker) given by its place on that disk. The walk of the disk meets it there.
func realPlace(path string, all []mountPoint, disks []mountedDisk) string {
	path = filepath.Clean(path)
	if p, err := filepath.EvalSymlinks(path); err == nil {
		path = p
	}
	var on *mountPoint
	for i := range all {
		if under(path, all[i].path) && (on == nil || len(all[i].path) >= len(on.path)) {
			on = &all[i]
		}
	}
	if on == nil {
		return path
	}
	inDisk := filepath.Join(on.root, strings.TrimPrefix(path, on.path))
	for _, d := range disks {
		if d.src == on.src && under(inDisk, d.root) {
			return filepath.Join(d.path, strings.TrimPrefix(inDisk, d.root))
		}
	}
	return path
}

var statDisk = func(path string) (diskSpace, error) {
	var s syscall.Statfs_t
	if err := syscall.Statfs(path, &s); err != nil {
		return diskSpace{}, err
	}
	b := int64(s.Bsize)
	d := diskSpace{Path: path, Used: int64(s.Blocks-s.Bfree) * b, Free: int64(s.Bavail) * b}
	d.Total = d.Used + d.Free // as df: what the system keeps for itself is in neither
	return d, nil
}

// diskOf is the disk a path is on, among the ones listed.
func diskOf(disks []mountedDisk, path string) string {
	best, long := "/", -1
	for _, d := range disks {
		for _, m := range append([]string{d.path}, d.extra...) {
			if under(path, m) && len(m) > long {
				best, long = d.path, len(m)
			}
		}
	}
	return best
}

// diskPlaces is where things are on the machine, links and repeated mounts resolved.
type diskPlaces struct {
	mounts                         []mountedDisk
	points                         []mountPoint
	docker, containerd, data, debs string
	dockerSeen                     string // as Docker says it, before links and mounts are resolved
}

type elsewhere struct{ path, role string } // role: folder of Navirack's data it stands for, "" for Docker

// kept lists the folders of Docker and of Navirack's data that are really somewhere else (volumes or backups moved to
// another disk, then linked or mounted back): on that disk, nothing else says whose they are.
func (p diskPlaces) kept(dataSeen string) []elsewhere {
	var paths []string
	for _, m := range p.points {
		paths = append(paths, m.path)
	}
	for _, dir := range []string{p.docker, p.data} {
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			if e.Type()&os.ModeSymlink != 0 {
				paths = append(paths, filepath.Join(dir, e.Name()))
			}
		}
	}
	var out []elsewhere
	seen := map[string]bool{}
	for _, path := range paths {
		role, ours := "", false
		for _, root := range []string{p.data, dataSeen} {
			if path != root && under(path, root) {
				role, _, _ = strings.Cut(strings.TrimPrefix(path, root+"/"), "/")
				ours = true
			}
		}
		for _, root := range []string{p.docker, p.dockerSeen, p.containerd, containerdDir} {
			ours = ours || path != root && under(path, root)
		}
		if !ours {
			continue
		}
		real := p.of(path)
		if seen[real] || under(real, p.docker) || under(real, p.containerd) || under(real, p.data) || under(p.data, real) || under(p.docker, real) {
			continue
		}
		seen[real] = true
		out = append(out, elsewhere{real, role})
	}
	return out
}

func (p diskPlaces) of(path string) string { return realPlace(path, p.points, p.mounts) }

// diskSpaces lists the disks worth showing: a small boot partition is left out, unless something of ours is on it.
func (a *Agent) diskSpaces() (diskPlaces, []diskSpace, error) {
	raw, err := os.ReadFile(mountInfoFile)
	if err != nil {
		return diskPlaces{}, nil, err
	}
	all := parseMounts(string(raw))
	at := diskPlaces{mounts: all, points: mountPoints(string(raw))}
	at.dockerSeen = a.dockerRoot()
	at.docker, at.containerd, at.data, at.debs = at.of(at.dockerSeen), at.of(containerdDir), at.of(a.cfg.DataDir), at.of(aptArchives)
	needed := map[string]bool{"/": true, diskOf(all, at.data): true, diskOf(all, at.docker): true}
	var mounts []mountedDisk
	spaces := []diskSpace{}
	for _, m := range all {
		if m.path != at.docker && under(m.path, at.docker) && !needed[m.path] && m.path != filepath.Join(at.docker, "volumes") {
			continue // what Docker mounts for itself (zfs)
		}
		s, err := statDisk(m.path)
		if err != nil || s.Total <= 0 || (s.Total < 5<<30 && !needed[m.path]) {
			continue
		}
		mounts, spaces = append(mounts, m), append(spaces, s)
	}
	if len(spaces) == 0 {
		return diskPlaces{}, nil, errors.New("disk usage unavailable")
	}
	at.mounts = mounts
	return at, spaces, nil
}

// ---------------------------------------------------------------------------------------------------- Docker

var dockerHTTP = &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/docker.sock")
}}}

// dockerAPI reads one answer of the Docker API. The command line has no way to ask for the images without also having
// Docker walk every volume, at full speed.
var dockerAPI = func(path string, out any) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker"+path, nil)
	if err != nil {
		return err
	}
	res, err := dockerHTTP.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("docker answered %d", res.StatusCode)
	}
	return json.NewDecoder(res.Body).Decode(out)
}

// dockerAPIVersion: the answers read here changed shape after 1.51, and choosing what to measure came with 1.42.
func dockerAPIVersion() (string, error) {
	var v struct{ ApiVersion, MinAPIVersion string }
	if err := dockerAPI("/version", &v); err != nil {
		return "", err
	}
	minor := func(s string) int { n, _ := strconv.Atoi(strings.TrimPrefix(s, "1.")); return n }
	if minor(v.ApiVersion) < 42 {
		return "", errors.New("Docker 23 or later is needed")
	}
	return "/v1." + strconv.Itoa(max(min(minor(v.ApiVersion), 51), minor(v.MinAPIVersion))), nil
}

type dfImage struct {
	ID         string `json:"Id"`
	RepoTags   []string
	Labels     map[string]string
	Size       int64
	SharedSize int64
	Containers int64
}
type dfCache struct {
	InUse, Shared bool
	Size          int64
}
type dfAnswer struct {
	LayersSize int64
	Images     []dfImage
	BuildCache []dfCache
}
type dockerContainer struct {
	ID      string `json:"Id"`
	Names   []string
	ImageID string
	State   string
	Labels  map[string]string
	SizeRw  int64
	Created int64
	Mounts  []struct{ Type, Name, Destination string }
}
type dockerVolume struct {
	Name, Driver, Mountpoint string
	Labels, Options          map[string]string
}

func (c dockerContainer) name() string {
	if len(c.Names) == 0 {
		return c.ID[:min(12, len(c.ID))]
	}
	return strings.TrimPrefix(c.Names[0], "/")
}

// dockerOwner reads who made something in Docker from its labels, then its name; "" when nothing says.
func dockerOwner(labels map[string]string, name string) string {
	project := labels["com.docker.compose.project"]
	switch {
	case labels[labelManaged] == "true", labels["managed-by"] == "navirack", labels["managed-by"] == "navirack-agent", project == stackProject,
		strings.HasPrefix(name, "navirack-"), strings.HasPrefix(name, "buildx_buildkit_navirack-"):
		return "navirack"
	case strings.HasPrefix(project, "coolify"), strings.HasPrefix(name, "coolify"):
		return "coolify"
	}
	for k := range labels {
		if strings.HasPrefix(k, "coolify.") {
			return "coolify"
		}
	}
	if project != "" {
		return "other"
	}
	return ""
}

func orOther(owner string) string {
	if owner == "" {
		return "other"
	}
	return owner
}

func (c dockerContainer) owner() string { return orOther(dockerOwner(c.Labels, c.name())) }

func (a *Agent) dockerRoot() string {
	if out, err := a.must(Cmd{Name: "docker", Args: []string{"info", "-f", "{{.DockerRootDir}}"}, Timeout: 30 * time.Second}); err == nil {
		if p := strings.TrimSpace(string(out)); strings.HasPrefix(p, "/") {
			return p
		}
	}
	return "/var/lib/docker"
}

// coolifyHere: its folder is on every server it manages, even one that only builds or whose containers are being replaced.
func coolifyHere(list []dockerContainer) bool {
	if _, err := os.Lstat(coolifyHome); err == nil || !errors.Is(err, os.ErrNotExist) {
		return true
	}
	for _, c := range list {
		if c.owner() == "coolify" {
			return true
		}
	}
	return false
}

func builderVolume(builder string) string { return "buildx_buildkit_" + builder + "0_state" }

// untagged: no name leads to this image any more.
func (i dfImage) untagged() bool {
	for _, t := range i.RepoTags {
		if t != "" && t != "<none>:<none>" {
			return false
		}
	}
	return true
}

// ---------------------------------------------------------------------------------------------------- measures

var remoteKind = regexp.MustCompile(`^(nfs|cifs|smb|fuse|ceph|gluster|lustre|afs|9p|davfs|ocfs|gfs)`)

// answers tells whether a mount point can be looked at in time.
var answers = func(path string, wait time.Duration) bool {
	done := make(chan struct{})
	go func() { _, _ = os.Lstat(path); close(done) }()
	select {
	case <-done:
		return true
	case <-time.After(wait):
		return false
	}
}

var globEscape = strings.NewReplacer(`\`, `\\`, `*`, `\*`, `?`, `\?`, `[`, `\[`)

// du gives the room taken by a folder and its subfolders down to a depth, without leaving its disk. Files that come and
// go meanwhile make du complain: what it counted still stands. Whatever is mounted inside is left out by name, a folder of
// the same disk mounted twice too. du still looks at each mount point: a network share that no longer answers would hold
// it for good, so such a share is tried first and the measure is given up.
func (a *Agent) du(path string, depth int, timeout time.Duration, exclude ...string) (map[string]int64, error) {
	args := []string{"-x", "-B1", "-d", strconv.Itoa(depth)}
	for _, e := range exclude {
		args = append(args, "--exclude="+globEscape.Replace(e))
	}
	seen := map[string]bool{}
	if raw, err := os.ReadFile(mountInfoFile); err == nil {
		disks := parseMounts(string(raw))
		for _, m := range mountPoints(string(raw)) {
			if mountedOnItself(m, disks) {
				continue // it has no other place: left out, it would be counted nowhere
			}
			if m.path != path && under(m.path, path) && !seen[m.path] && !slices.ContainsFunc(exclude, func(e string) bool { return under(m.path, e) }) {
				if remoteKind.MatchString(m.kind) && !answers(m.path, 5*time.Second) {
					return nil, fmt.Errorf("%s does not answer", m.path)
				}
				seen[m.path] = true
				args = append(args, "--exclude="+globEscape.Replace(m.path))
			}
		}
	}
	rows := map[string]int64{}
	feed := &lineFeed{line: func(l string) {
		n, p, ok := strings.Cut(l, "\t")
		if b, err := strconv.ParseInt(n, 10, 64); ok && err == nil && strings.HasPrefix(p, "/") {
			rows[p] = b
		}
	}}
	_, err := a.run.Run(Cmd{Name: "du", Args: append(args, "--", path), Stdout: feed, Timeout: timeout, Background: true})
	feed.flush()
	if err != nil {
		return nil, err
	}
	if _, ok := rows[path]; !ok {
		return nil, fmt.Errorf("%s could not be measured", path)
	}
	return rows, nil
}

func fileRoom(path string) int64 {
	var st syscall.Stat_t
	if syscall.Lstat(path, &st) != nil {
		return 0
	}
	return st.Blocks * 512
}

func (a *Agent) diskUsage(part string) (diskPart, error) {
	r := diskPart{Disks: []diskSpace{}, Items: []diskItem{}, Cleanable: []cleanable{}, Missed: []string{}}
	at, spaces, err := a.diskSpaces()
	if err != nil {
		return r, err
	}
	r.Disks = spaces
	switch part {
	case "disks":
	case "quick":
		a.measureDocker(&r, at)
	case "volumes":
		a.measureVolumes(&r, at)
	case "files":
		a.measureFiles(&r, at)
	default:
		return r, fmt.Errorf("unknown part")
	}
	kept := r.Items[:0]
	for _, i := range r.Items {
		if i.Bytes > 0 {
			kept = append(kept, i)
		}
	}
	r.Items = kept
	return r, nil
}

func (a *Agent) measureDocker(r *diskPart, at diskPlaces) {
	root, disk := at.docker, diskOf(at.mounts, at.docker)
	// Downloaded packages, already installed: apt fetches them again if it ever needs them.
	debs, _ := filepath.Glob(filepath.Join(aptArchives, "*.deb"))
	var packages int64
	for _, f := range debs {
		packages += fileRoom(f)
	}
	r.Items = append(r.Items, diskItem{Type: "path", Owner: "system", Name: aptArchives, Bytes: packages, Disk: diskOf(at.mounts, at.debs)})
	r.Cleanable = append(r.Cleanable, cleanable{cleanPackages, packages, len(debs)})

	api, err := dockerAPIVersion()
	if err != nil {
		r.Missed = append(r.Missed, "docker: "+firstLine(err.Error()))
		return
	}
	var containers []dockerContainer
	if err := dockerAPI(api+"/containers/json?all=1&size=1", &containers); err != nil {
		r.Missed = append(r.Missed, "containers: "+firstLine(err.Error()))
		return // without them, nothing says which images are used
	}
	usedBy := map[string]string{} // image -> who runs it, Navirack first
	tools := cleanable{Key: cleanTools}
	for _, c := range containers {
		c.SizeRw = max(c.SizeRw, 0) // -1: Docker could not tell
		owner := c.owner()
		if usedBy[c.ImageID] != "navirack" {
			usedBy[c.ImageID] = owner
		}
		item := diskItem{Type: "container", Owner: owner, Name: c.name(), Bytes: c.SizeRw, Disk: disk, Env: c.Labels[a.cfg.ContainerLabel], Svc: c.Labels[labelSvc], Role: c.Labels[labelRole], InUse: c.State == "running"}
		r.Items = append(r.Items, item)
		var logs int64
		for _, pattern := range []string{"*-json.log*", "local-logs/container.log*"} {
			found, _ := filepath.Glob(filepath.Join(root, "containers", c.ID, pattern))
			for _, f := range found {
				logs += fileRoom(f)
			}
		}
		item.Type, item.Bytes = "log", logs
		r.Items = append(r.Items, item)
		if c.Labels["managed-by"] == "navirack-agent" && (c.State == "exited" || c.State == "dead") && time.Since(time.Unix(c.Created, 0)) > time.Hour {
			tools.Bytes += c.SizeRw + logs
			tools.Count++
		}
	}
	r.Cleanable = append(r.Cleanable, tools)
	coolify := coolifyHere(containers)

	var df dfAnswer
	if err := dockerAPI(api+"/system/df?type=image&type=build-cache", &df); err != nil {
		r.Missed = append(r.Missed, "images: "+firstLine(err.Error()))
	} else {
		shared, images := df.LayersSize, cleanable{Key: cleanImages}
		for _, i := range df.Images {
			own := max(i.Size-max(i.SharedSize, 0), 0)
			shared -= own
			name := i.ID
			if !i.untagged() {
				name = i.RepoTags[0]
			}
			owner := dockerOwner(i.Labels, name) // Navirack's images carry a Coolify label too, next to it: ours is read first
			if owner == "" || i.Labels[labelManaged] != "true" && usedBy[i.ID] == "navirack" {
				owner = usedBy[i.ID]
			}
			inUse := usedBy[i.ID] != "" || i.Containers > 0
			if i.untagged() && !inUse && i.Labels[labelManaged] == "true" {
				images.Bytes += own
				images.Count++
			}
			if strings.HasPrefix(filepath.Base(name), "navirack") { // the panel's own versions
				owner = "navirack"
			}
			env := i.Labels[labelEnv]
			for _, repo := range []string{imageRepo, legacyImageRepo} { // built before the rename: only its name says whose it is
				if rest, ok := strings.CutPrefix(name, repo); ok && env == "" {
					env, _, _ = strings.Cut(rest, ":")
					owner = "navirack"
				}
			}
			r.Items = append(r.Items, diskItem{Type: "image", Owner: orOther(owner), Name: name, Bytes: own, Disk: disk, Env: env, InUse: inUse})
		}
		r.Items = append(r.Items, diskItem{Type: "image-shared", Owner: "navirack", Bytes: shared, Disk: disk, InUse: true})
		r.Cleanable = append(r.Cleanable, images)
	}

	// Build cache: the sites' builder keeps its own, in a volume. Docker's default one also serves Coolify and whatever is
	// built by hand on the server: it is only offered where the sites have no builder of their own.
	cache := cleanable{Key: cleanCache}
	if b := a.ecfg().Builder; b != "" {
		size := int64(0)
		var v dockerVolume
		if dockerAPI(api+"/volumes/"+url.PathEscape(builderVolume(b)), &v) == nil && strings.HasPrefix(v.Mountpoint, "/") {
			if rows, err := a.du(v.Mountpoint, 0, 20*time.Minute); err == nil {
				size = rows[v.Mountpoint]
			} else {
				r.Missed = append(r.Missed, "build cache: "+firstLine(err.Error()))
			}
			r.Items = append(r.Items, diskItem{Type: "build-cache", Owner: "navirack", Name: b, Bytes: size, Disk: disk, InUse: true})
		}
		cache.Bytes = min(a.builderReclaimable(b), size)
	}
	var own, free int64
	for _, c := range df.BuildCache {
		if c.Shared {
			continue // counted with the images
		}
		own += c.Size
		if !c.InUse {
			free += c.Size
		}
	}
	owner := "navirack"
	if coolify {
		owner = "coolify"
	} else if a.ecfg().Builder == "" {
		cache.Bytes += free
	}
	r.Items = append(r.Items, diskItem{Type: "build-cache", Owner: owner, Name: "default", Bytes: own, Disk: disk, InUse: true})
	r.Cleanable = append(r.Cleanable, cache)
}

// builderReclaimable reads the "Reclaimable: 420.1MB" line that ends the list of a builder's cache. 0 when it is stopped.
func (a *Agent) builderReclaimable(builder string) int64 {
	if out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.State.Running}}", "buildx_buildkit_" + builder + "0"}, Timeout: 20 * time.Second}); err != nil || strings.TrimSpace(string(out)) != "true" {
		return 0
	}
	var mb float64
	feed := &lineFeed{line: func(l string) {
		if k, v, ok := strings.Cut(l, ":"); ok && strings.TrimSpace(k) == "Reclaimable" {
			mb = reclaimedMb("Total reclaimed space: " + strings.TrimSpace(v))
		}
	}}
	_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"buildx", "du", "--builder", builder}, Stdout: feed, Timeout: 2 * time.Minute})
	feed.flush()
	return int64(mb * 1048576)
}

func (a *Agent) measureVolumes(r *diskPart, at diskPlaces) {
	api, err := dockerAPIVersion()
	var list struct{ Volumes []dockerVolume }
	var containers []dockerContainer
	if err == nil {
		err = dockerAPI(api+"/volumes", &list)
	}
	if err == nil {
		err = dockerAPI(api+"/containers/json?all=1", &containers)
	}
	if err != nil {
		r.Missed = append(r.Missed, "volumes: "+firstLine(err.Error()))
		return
	}
	users := map[string]dockerContainer{}
	for _, c := range containers {
		for _, m := range c.Mounts {
			if m.Type == "volume" {
				users[m.Name] = c
			}
		}
	}
	deadline := time.Now().Add(30 * time.Minute)
	for _, v := range list.Volumes {
		// A volume of another kind, or placed elsewhere by its options (network share…), takes no room we can tell here.
		if v.Driver != "local" || v.Options["device"] != "" || !strings.HasPrefix(v.Mountpoint, "/") || v.Name == builderVolume(a.ecfg().Builder) {
			continue
		}
		left := min(time.Until(deadline), 15*time.Minute)
		if left <= 0 {
			r.Missed = append(r.Missed, v.Name)
			continue
		}
		user, used := users[v.Name]
		item := diskItem{Type: "volume", Owner: dockerOwner(v.Labels, v.Name), Name: v.Name, Disk: diskOf(at.mounts, at.of(v.Mountpoint)), Env: v.Labels[labelEnv], Svc: v.Labels[labelSvc], Role: v.Labels[labelRole], InUse: used}
		if used {
			if item.Owner == "" {
				item.Owner = user.owner()
			}
			if item.Role == "" {
				item.Role = user.Labels[labelRole]
			}
		}
		item.Owner = orOther(item.Owner)
		rows, err := a.du(v.Mountpoint, 0, left)
		if err != nil {
			r.Missed = append(r.Missed, v.Name)
			continue
		}
		item.Bytes = rows[v.Mountpoint]
		r.Items = append(r.Items, item)
	}
}

// openFolders: shown by what they hold, the others as one line.
var openFolders = map[string]bool{"/": true, "/var": true, "/var/lib": true, "/var/cache": true, "/home": true, "/opt": true, "/srv": true, "/data": true, "/mnt": true, "/media": true}

var systemFolders = []string{"/usr", "/var", "/etc", "/boot", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/snap"}

func pathOwner(p string) string {
	switch {
	case p == coolifyDir:
		return "coolify"
	case strings.HasPrefix(p, "/opt/navirack"):
		return "navirack"
	case p == "/":
		return "system"
	}
	for _, s := range systemFolders {
		if p == s || strings.HasPrefix(p, s+"/") {
			return "system"
		}
	}
	return "other"
}

// splitFolders turns du's lines into parts that add up to the whole, each counted once.
func splitFolders(rows map[string]int64, top string) []diskItem {
	children := map[string][]string{}
	for p := range rows {
		if p != top {
			d := filepath.Dir(p)
			children[d] = append(children[d], p)
		}
	}
	var out []diskItem
	var walk func(p string)
	walk = func(p string) {
		left := rows[p]
		if p == top || openFolders[p] {
			for _, c := range children[p] {
				if rows[c] >= smallPath {
					left -= rows[c]
					walk(c)
				}
			}
		}
		out = append(out, diskItem{Type: "path", Owner: pathOwner(p), Name: p, Bytes: left, InUse: true})
	}
	walk(top)
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (a *Agent) measureFiles(r *diskPart, at diskPlaces) {
	data, mounts := at.data, at.mounts
	skip := []string{at.docker, at.containerd, data, at.debs}
	deadline := time.Now().Add(40 * time.Minute)
	if rows, err := a.du(data, 2, 20*time.Minute); err != nil {
		r.Missed = append(r.Missed, data)
	} else {
		// One line per folder; the shared database engine keeps one folder per database, each counted on its own.
		engine := filepath.Join(data, "mariadb")
		left := rows[data]
		for p, n := range rows {
			item := diskItem{Type: "path", Owner: "navirack", Name: p, Role: filepath.Base(p), Bytes: n, Disk: diskOf(mounts, p), InUse: true}
			switch filepath.Dir(p) {
			case data:
				if n < smallPath && p != engine {
					continue
				}
				left -= n
				if p == engine {
					for d, m := range rows {
						if filepath.Dir(d) == engine && m >= 1<<20 {
							item.Bytes -= m
						}
					}
				}
			case engine:
				if n < 1<<20 {
					continue
				}
				item.Type, item.Role, item.Name = "database", "", filepath.Base(p)
			default:
				continue
			}
			r.Items = append(r.Items, item)
		}
		r.Items = append(r.Items, diskItem{Type: "path", Owner: "navirack", Name: data, Bytes: left, Disk: diskOf(mounts, data), InUse: true})
	}
	for _, k := range at.kept(filepath.Clean(a.cfg.DataDir)) {
		if k.role != "" {
			rows, err := a.du(k.path, 0, max(time.Until(deadline), time.Second))
			if err != nil {
				r.Missed = append(r.Missed, k.path) // walked with the rest of its disk, then
				continue
			}
			r.Items = append(r.Items, diskItem{Type: "path", Owner: "navirack", Name: k.path, Role: k.role, Bytes: rows[k.path], Disk: diskOf(mounts, k.path), InUse: true})
		}
		skip = append(skip, k.path)
	}
	var swap []diskItem
	if raw, err := os.ReadFile(swapsFile); err == nil {
		for _, l := range strings.Split(string(raw), "\n") {
			if f := strings.Fields(l); len(f) >= 2 && f[1] == "file" {
				swap = append(swap, diskItem{Type: "swap", Owner: "system", Name: f[0], Bytes: fileRoom(f[0]), Disk: diskOf(mounts, f[0]), InUse: true})
				skip = append(skip, f[0])
			}
		}
	}
	r.Items = append(r.Items, swap...)
	for _, m := range mounts {
		for _, top := range append([]string{m.path}, m.extra...) {
			depth := 1
			if top == "/" {
				depth = 3
			}
			if under(top, at.docker) || under(top, at.containerd) || top == data || top == at.debs {
				continue // the whole disk is counted elsewhere
			}
			if under(top, data) { // one folder of ours on its own disk (backups…)
				depth = 0
			}
			left := time.Until(deadline)
			if left <= 0 {
				r.Missed = append(r.Missed, top)
				continue
			}
			rows, err := a.du(top, depth, left, skip...)
			if err == nil && under(top, data) {
				role, _, _ := strings.Cut(strings.TrimPrefix(top, data+"/"), "/")
				r.Items = append(r.Items, diskItem{Type: "path", Owner: "navirack", Name: top, Role: role, Bytes: rows[top], Disk: m.path, InUse: true})
				continue
			}
			if err != nil {
				r.Missed = append(r.Missed, top)
				continue
			}
			for _, i := range splitFolders(rows, top) {
				i.Disk = m.path
				r.Items = append(r.Items, i)
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------------- cleaning

type cleanStep struct {
	key, label, bin string
	args            []string
}

// cleanSteps are the commands that clean the kinds asked for.
//
// Asked from the disk page (cacheHours 0): only what is Navirack's. By the regular cleanup: build cache used in the last
// cacheHours stays, and where there is no Coolify it also takes the untagged images and the old default build cache of the
// whole server, which hold the past versions of the panel and of the applications. unsure is why Docker could not tell
// whether Coolify is there: only what is Navirack's is cleaned then.
func (a *Agent) cleanSteps(keys []string, cacheHours int) (steps []cleanStep, unsure error) {
	var recent []string
	if cacheHours > 0 {
		recent = []string{"--filter", "until=" + strconv.Itoa(cacheHours) + "h"}
	}
	var containers []dockerContainer
	unsure = dockerAPI("/containers/json?all=1", &containers)
	alone := unsure == nil && !coolifyHere(containers)
	for _, k := range keys {
		switch k {
		case cleanImages: // untagged only
			args := []string{"image", "ls", "-q", "--no-trunc", "--filter", "dangling=true"}
			if cacheHours == 0 || !alone {
				args = append(args, "--filter", "label="+labelManaged+"=true")
			}
			steps = append(steps, cleanStep{k, "dangling images", "docker", args})
		case cleanCache:
			// The sites' builder keeps its own cache, that "builder prune" never touches: usually the largest of all.
			if b := a.ecfg().Builder; b != "" {
				steps = append(steps, cleanStep{k, "build cache of the sites", "docker", append([]string{"buildx", "prune", "--builder", b, "-f"}, recent...)})
			}
			if alone && (cacheHours > 0 || a.ecfg().Builder == "") {
				steps = append(steps, cleanStep{k, "build cache", "docker", append([]string{"builder", "prune", "-f"}, recent...)})
			}
		case cleanTools:
			// They normally remove themselves; a crash can leave some behind. One made in the last hour may be about to start.
			steps = append(steps, cleanStep{k, "stopped tool containers", "docker", []string{"container", "prune", "-f", "--filter", "label=managed-by=navirack-agent", "--filter", "until=1h"}})
		case cleanPackages:
			steps = append(steps, cleanStep{k, "packages", "apt-get", []string{"clean"}})
		}
	}
	return steps, unsure
}

// clean runs one step and returns what the command printed.
//
// Images are removed one by one. "docker image prune" makes any image being downloaded or loaded at that moment fail, even
// when it finds nothing to remove (Docker 29): a deployment in progress, or a download of Coolify's.
func (a *Agent) clean(s cleanStep) ([]byte, error) {
	out, err := a.must(Cmd{Name: s.bin, Args: s.args, Timeout: 15 * time.Minute, Background: true})
	if s.key != cleanImages || err != nil {
		return out, err
	}
	for _, id := range slices.Compact(slices.Sorted(slices.Values(strings.Fields(string(out))))) {
		if !imageID.MatchString(id) {
			continue
		}
		// Built again meanwhile and named: a site runs it now.
		if tags, e := a.must(Cmd{Name: "docker", Args: []string{"image", "inspect", "-f", "{{len .RepoTags}}", id}, Timeout: 30 * time.Second}); e != nil {
			if !gone(e) {
				err = e
			}
			continue
		} else if strings.TrimSpace(string(tags)) != "0" {
			continue
		}
		// Without -f, Docker refuses an image that a container, even a stopped one, was made from: it stays.
		if _, e := a.must(Cmd{Name: "docker", Args: []string{"image", "rm", id}, Timeout: 2 * time.Minute, Background: true}); e != nil &&
			!strings.Contains(e.Error(), "conflict") && !gone(e) {
			err = e
		}
	}
	return nil, err
}

func gone(err error) bool { return strings.Contains(strings.ToLower(err.Error()), "no such image") }

var imageID = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

type cleanResult struct {
	Freed  int64             `json:"freed"`
	Failed map[string]string `json:"failed"`
}

// diskClean removes the kinds asked for, each found again at that moment: nothing is deleted from an old list.
func (a *Agent) diskClean(keys []string) (cleanResult, error) {
	r := cleanResult{Failed: map[string]string{}}
	at, before, err := a.diskSpaces()
	if err != nil {
		return r, err
	}
	for _, k := range keys {
		if k != cleanImages && k != cleanCache && k != cleanTools && k != cleanPackages {
			return r, fmt.Errorf("unknown item")
		}
	}
	steps, unsure := a.cleanSteps(keys, 0)
	if unsure != nil && a.ecfg().Builder == "" && slices.Contains(keys, cleanCache) {
		r.Failed[cleanCache] = firstLine(unsure.Error())
	}
	for _, s := range steps {
		if _, err := a.clean(s); err != nil {
			r.Failed[s.key] = firstLine(err.Error())
		}
	}
	// What the disks gained: Docker's own figures count shared layers it did not free.
	for _, b := range before {
		if after, err := statDisk(b.Path); err == nil && (b.Path == diskOf(at.mounts, at.docker) || b.Path == diskOf(at.mounts, at.debs)) {
			r.Freed += max(after.Free-b.Free, 0)
		}
	}
	return r, nil
}
