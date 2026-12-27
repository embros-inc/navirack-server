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
)

var (
	mountInfoFile = "/proc/self/mountinfo" // overridden in tests
	swapsFile     = "/proc/swaps"
	aptArchives   = packageDir
)

// ---------------------------------------------------------------------------------------------------- disks

type mountedDisk struct {
	path  string
	extra []string // subvolumes of the same disk mounted elsewhere (btrfs)
}

var diskTypes = map[string]bool{"ext2": true, "ext3": true, "ext4": true, "xfs": true, "btrfs": true, "zfs": true, "f2fs": true, "jfs": true}

// parseMounts keeps the real disks of the machine: no network share, no memory, no folder mounted a second time.
func parseMounts(info string) []mountedDisk {
	var list []mountedDisk
	at := map[string]int{}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	for _, line := range strings.Split(info, "\n") {
		left, right, ok := strings.Cut(line, " - ")
		l, r := strings.Fields(left), strings.Fields(right)
		if !ok || len(l) < 6 || len(r) < 2 {
			continue
		}
		root, path, kind, source := l[3], unescape.Replace(l[4]), r[0], r[1]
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
		list = append(list, mountedDisk{path: path})
	}
	return list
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
			if (m == "/" || path == m || strings.HasPrefix(path, m+"/")) && len(m) > long {
				best, long = d.path, len(m)
			}
		}
	}
	return best
}

// diskSpaces lists the disks worth showing: a small boot partition is left out, unless something of ours is on it.
func (a *Agent) diskSpaces(dockerRoot string) ([]mountedDisk, []diskSpace, error) {
	raw, err := os.ReadFile(mountInfoFile)
	if err != nil {
		return nil, nil, err
	}
	all := parseMounts(string(raw))
	needed := map[string]bool{"/": true, diskOf(all, a.cfg.DataDir): true, diskOf(all, dockerRoot): true}
	var mounts []mountedDisk
	spaces := []diskSpace{}
	for _, m := range all {
		s, err := statDisk(m.path)
		if err != nil || s.Total <= 0 || (s.Total < 5<<30 && !needed[m.path]) {
			continue
		}
		mounts, spaces = append(mounts, m), append(spaces, s)
	}
	if len(spaces) == 0 {
		return nil, nil, errors.New("disk usage unavailable")
	}
	return mounts, spaces, nil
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

func hasCoolify(list []dockerContainer) bool {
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

// du gives the room taken by a folder and its subfolders down to a depth, without leaving its disk. Files that come and
// go meanwhile make du complain: what it counted still stands.
func (a *Agent) du(path string, depth int, timeout time.Duration, exclude ...string) (map[string]int64, error) {
	args := []string{"-x", "-B1", "-d", strconv.Itoa(depth)}
	for _, e := range exclude {
		args = append(args, "--exclude="+e)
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
	root := a.dockerRoot()
	mounts, spaces, err := a.diskSpaces(root)
	if err != nil {
		return r, err
	}
	r.Disks = spaces
	switch part {
	case "disks":
	case "quick":
		a.measureDocker(&r, root, diskOf(mounts, root), mounts)
	case "volumes":
		a.measureVolumes(&r, mounts)
	case "files":
		a.measureFiles(&r, root, mounts)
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

func (a *Agent) measureDocker(r *diskPart, root, disk string, mounts []mountedDisk) {
	// Downloaded packages, already installed: apt fetches them again if it ever needs them.
	debs, _ := filepath.Glob(filepath.Join(aptArchives, "*.deb"))
	var packages int64
	for _, f := range debs {
		packages += fileRoom(f)
	}
	r.Items = append(r.Items, diskItem{Type: "path", Owner: "system", Name: aptArchives, Bytes: packages, Disk: diskOf(mounts, aptArchives)})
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
	coolify := hasCoolify(containers)

	var df dfAnswer
	if err := dockerAPI(api+"/system/df?type=image&type=build-cache", &df); err != nil {
		r.Missed = append(r.Missed, "images: "+firstLine(err.Error()))
	} else {
		shared, images := df.LayersSize, cleanable{Key: cleanImages}
		for _, i := range df.Images {
			own := i.Size - max(i.SharedSize, 0)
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
			r.Items = append(r.Items, diskItem{Type: "image", Owner: orOther(owner), Name: name, Bytes: own, Disk: disk, Env: i.Labels[labelEnv], InUse: inUse})
		}
		r.Items = append(r.Items, diskItem{Type: "image-shared", Owner: "navirack", Bytes: shared, Disk: disk, InUse: true})
		r.Cleanable = append(r.Cleanable, images)
	}

	// Build cache: the sites' builder keeps its own, in a volume; Docker's default one is shared with Coolify.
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
	} else {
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

func (a *Agent) measureVolumes(r *diskPart, mounts []mountedDisk) {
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
	deadline := time.Now().Add(40 * time.Minute)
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
		item := diskItem{Type: "volume", Owner: dockerOwner(v.Labels, v.Name), Name: v.Name, Disk: diskOf(mounts, v.Mountpoint), Env: v.Labels[labelEnv], Svc: v.Labels[labelSvc], Role: v.Labels[labelRole], InUse: used}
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
	case p == "/data/coolify":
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

func (a *Agent) measureFiles(r *diskPart, root string, mounts []mountedDisk) {
	data := filepath.Clean(a.cfg.DataDir)
	skip := []string{root, "/var/lib/containerd", data, aptArchives}
	if rows, err := a.du(data, 2, 30*time.Minute); err != nil {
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
			var inside []string
			for _, s := range skip {
				if s != top {
					inside = append(inside, s)
				} else {
					inside = nil // the whole disk is counted elsewhere
					depth = -1
					break
				}
			}
			if depth < 0 {
				continue
			}
			rows, err := a.du(top, depth, 40*time.Minute, inside...)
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

// cleanSteps are the commands that clean the kinds asked for. Build cache used in the last cacheHours stays. unsure is why
// Docker's default build cache was left out: Coolify builds with it too, so it is only emptied where there is no Coolify.
func (a *Agent) cleanSteps(keys []string, cacheHours int) (steps []cleanStep, unsure error) {
	var recent []string
	if cacheHours > 0 {
		recent = []string{"--filter", "until=" + strconv.Itoa(cacheHours) + "h"}
	}
	for _, k := range keys {
		switch k {
		case cleanImages: // untagged only, and ours
			steps = append(steps, cleanStep{k, "dangling images", "docker", []string{"image", "prune", "-f", "--filter", "label=" + labelManaged + "=true"}})
		case cleanCache:
			// The sites' builder keeps its own cache, that "builder prune" never touches: usually the largest of all.
			if b := a.ecfg().Builder; b != "" {
				steps = append(steps, cleanStep{k, "build cache of the sites", "docker", append([]string{"buildx", "prune", "--builder", b, "-f"}, recent...)})
			}
			var containers []dockerContainer
			api, err := dockerAPIVersion()
			if err == nil {
				err = dockerAPI(api+"/containers/json?all=1", &containers)
			}
			if err != nil {
				unsure = err
			} else if !hasCoolify(containers) {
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

type cleanResult struct {
	Freed  int64             `json:"freed"`
	Failed map[string]string `json:"failed"`
}

// diskClean removes the kinds asked for, each found again at that moment: nothing is deleted from an old list.
func (a *Agent) diskClean(keys []string) (cleanResult, error) {
	r := cleanResult{Failed: map[string]string{}}
	root := a.dockerRoot()
	mounts, before, err := a.diskSpaces(root)
	if err != nil {
		return r, err
	}
	for _, k := range keys {
		if k != cleanImages && k != cleanCache && k != cleanTools && k != cleanPackages {
			return r, fmt.Errorf("unknown item")
		}
	}
	steps, unsure := a.cleanSteps(keys, 0)
	if unsure != nil {
		r.Failed[cleanCache] = firstLine(unsure.Error())
	}
	for _, s := range steps {
		if _, err := a.must(Cmd{Name: s.bin, Args: s.args, Timeout: 15 * time.Minute, Background: true}); err != nil {
			r.Failed[s.key] = firstLine(err.Error())
		}
	}
	// What the disks gained: Docker's own figures count shared layers it did not free.
	for _, b := range before {
		if after, err := statDisk(b.Path); err == nil && (b.Path == diskOf(mounts, root) || b.Path == diskOf(mounts, aptArchives)) {
			r.Freed += max(after.Free-b.Free, 0)
		}
	}
	return r, nil
}
