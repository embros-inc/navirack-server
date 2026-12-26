package main

// The old server's side of a transfer to another Navirack server: it reads the files and databases of a site and seals
// them for the new server (moveseal.go). Nothing here writes to the site, which stays online meanwhile.
//
//	moveList      the folders and files of the site, one JSON line each
//	moveFiles     the content of the files asked for
//	moveDump      prepares an export of the database in the background, then says when it is ready
//	moveDumpRead  the bytes of that export, from any position (a cut transfer goes on where it stopped)

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
)

// moveWork holds the files being received, at the root of the volume: same file system, so each one takes its place at once.
const moveWork = ".navirack-move"

// moveDumpKept is how long an export waits for the new server after it was last asked for.
const moveDumpKept = 2 * time.Hour

const moveMaxItems = 2000

// moveSpec are the arguments of the transfer calls, on both sides.
type moveSpec struct {
	Key     []byte     `json:"key"`
	Context string     `json:"context"` // of the answer (old server)
	Items   []moveItem `json:"items"`
	Dump    string     `json:"dump"`
	Offset  int64      `json:"offset"`
	// New server: where to read from, and for how long this call may work before it hands over to the next one.
	URL    string `json:"url"`
	ID     string `json:"id"`
	Peer   string `json:"peer"`
	Remote int    `json:"remote"` // environment number on the old server (with Volume: service number)
	Volume string `json:"volume"` // a volume of a catalogue service instead of the files of a site
	SliceS int    `json:"sliceS"`
	// moveSettle: database settings before and after, address the site answers on until the switch.
	Before map[string]string `json:"before"`
	After  map[string]string `json:"after"`
	Home   string            `json:"home"`
}

// moveItem asks for a file: a part of a large one (Size and Mtime say which version of it), or all of it as it is.
type moveItem struct {
	Path   []byte `json:"p"`
	Offset int64  `json:"o,omitempty"`
	Length int64  `json:"n,omitempty"`
	Size   int64  `json:"s"`
	Mtime  int64  `json:"m,string"` // nanoseconds do not fit a number of the panel, which reads the request
	Whole  bool   `json:"w,omitempty"`
}

// moveEntry is a line of the list. Names are bytes: a file name need not be UTF-8.
type moveEntry struct {
	Head  *moveHead `json:"head,omitempty"`
	Dir   *moveDir  `json:"dir,omitempty"` // the lines that follow are what this folder holds
	Name  []byte    `json:"n,omitempty"`
	Type  string    `json:"t,omitempty"` // f, d, l
	Size  int64     `json:"s,omitempty"`
	Mtime int64     `json:"m,omitempty"`
	Mode  uint32    `json:"p,omitempty"`
	UID   int       `json:"u,omitempty"`
	GID   int       `json:"g,omitempty"`
	Link  []byte    `json:"l,omitempty"`
	End   *moveEnd  `json:"end,omitempty"`
}

type moveHead struct {
	SiteUID int `json:"siteUid"`
}

type moveDir struct {
	Path []byte `json:"path"`
	Mode uint32 `json:"p"`
	UID  int    `json:"u"`
	GID  int    `json:"g"`
}

type moveEnd struct {
	Files   int64 `json:"files"`
	Bytes   int64 `json:"bytes"`
	Skipped int64 `json:"skipped"` // sockets, pipes, devices
}

// fileHead and fileTail go around the content of a file. Same: it did not change while it was read.
type fileHead struct {
	State string `json:"state"` // ok, changed (not the version asked for), gone, error
	Size  int64  `json:"s"`
	Mtime int64  `json:"m"`
	Error string `json:"error,omitempty"`
}

type fileTail struct {
	Same bool `json:"same"`
}

// modeBits keeps what a site's file may carry to another server: rights, plus the folder bits. Never setuid.
func modeBits(m os.FileMode) uint32 {
	b := uint32(m.Perm())
	if m.IsDir() {
		if m&os.ModeSetgid != 0 {
			b |= 0o2000
		}
		if m&os.ModeSticky != 0 {
			b |= 0o1000
		}
	}
	return b
}

// sealedPipe runs write in the background and gives its sealed output to read. Closing it early stops write.
func sealedPipe(key []byte, context string, write func(w io.Writer) error) (io.ReadCloser, error) {
	if len(key) != 32 || context == "" {
		return nil, errors.New("invalid transfer key")
	}
	pr, pw := io.Pipe()
	go func() {
		s, err := newSealWriter(pw, key, context)
		if err == nil {
			b := bufio.NewWriterSize(s, sealChunk)
			if err = write(b); err == nil {
				err = b.Flush()
			}
			if err == nil {
				err = s.Close()
			}
		}
		pw.CloseWithError(err) // nil: a plain end
	}()
	return pr, nil
}

// openMove opens the sealed answer of the streamed calls of a transfer.
func (a *Agent) openMove(method string, x *Args) (io.ReadCloser, int64, error) {
	m := x.Move
	if method == "moveDumpRead" {
		f, err := a.moveDumps.open(x.EnvSlug, m.Dump, m.Offset)
		if err != nil {
			return nil, 0, err
		}
		r, err := sealedPipe(m.Key, m.Context, func(w io.Writer) error {
			defer f.Close()
			_, err := io.Copy(w, f)
			return err
		})
		return r, -1, err
	}
	if len(m.Items) > moveMaxItems {
		return nil, 0, errors.New("too many files in one request")
	}
	vol, uid, err := a.moveRoot(x, false)
	if err != nil {
		return nil, 0, err
	}
	root, err := os.OpenRoot(vol)
	if err != nil {
		return nil, 0, err
	}
	r, err := sealedPipe(m.Key, m.Context, func(w io.Writer) error {
		defer root.Close()
		if method == "moveList" {
			return writeMoveList(w, root, uid)
		}
		buf := make([]byte, sealChunk)
		for _, it := range m.Items {
			if err := writeMoveFile(w, root, it, buf); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		root.Close()
	}
	return r, -1, err
}

func writeMoveList(w io.Writer, root *os.Root, siteUID int) error {
	enc := json.NewEncoder(w)
	if err := enc.Encode(moveEntry{Head: &moveHead{SiteUID: siteUID}}); err != nil {
		return err
	}
	var end moveEnd
	if err := listMoveDir(enc, root, "", &end); err != nil {
		return err
	}
	return enc.Encode(moveEntry{End: &end})
}

// listMoveDir writes what a folder holds, then goes into its folders: the reader knows all of a folder at once, and only
// one level of names is ever kept.
func listMoveDir(enc *json.Encoder, root *os.Root, rel string, end *moveEnd) error {
	d, err := root.Open(".")
	if err != nil {
		return err
	}
	defer d.Close()
	st, err := d.Stat()
	if err != nil {
		return err
	}
	uid, gid := ownerOf(st)
	if err := enc.Encode(moveEntry{Dir: &moveDir{Path: []byte(rel), Mode: modeBits(st.Mode()), UID: uid, GID: gid}}); err != nil {
		return err
	}
	var folders []string
	for {
		names, err := d.Readdirnames(1000)
		for _, name := range names {
			if rel == "" && name == moveWork {
				continue
			}
			fi, err := root.Lstat(name)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			e := moveEntry{Name: []byte(name), Mode: modeBits(fi.Mode())}
			e.UID, e.GID = ownerOf(fi)
			switch {
			case fi.Mode().IsRegular():
				e.Type, e.Size, e.Mtime = "f", fi.Size(), fi.ModTime().UnixNano()
				end.Files++
				end.Bytes += fi.Size()
			case fi.IsDir():
				e.Type = "d"
				folders = append(folders, name)
			case fi.Mode()&os.ModeSymlink != 0:
				link, err := root.Readlink(name)
				if err != nil {
					continue // replaced meanwhile
				}
				e.Type, e.Link = "l", []byte(link)
			default:
				end.Skipped++
				continue
			}
			if err := enc.Encode(e); err != nil {
				return err
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	d.Close()
	for _, name := range folders {
		sub, err := openRealDir(root, name)
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, errNotDir) {
			continue // removed or replaced since
		}
		if err != nil {
			return err
		}
		err = listMoveDir(enc, sub, path.Join(rel, name), end)
		sub.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

var errNotDir = errors.New("not a folder")

// openRealDir opens a folder of root as a root of its own, never through a symbolic link: a link to a parent folder would
// be read for ever.
func openRealDir(root *os.Root, name string) (*os.Root, error) {
	fi, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !fi.IsDir() {
		return nil, errNotDir
	}
	sub, err := root.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	now, err := sub.Stat(".")
	if err != nil || !os.SameFile(fi, now) {
		sub.Close()
		return nil, errNotDir
	}
	return sub, nil
}

func writeFrame(w io.Writer, b []byte) error {
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(len(b)))
	if _, err := w.Write(n[:]); err != nil {
		return err
	}
	_, err := w.Write(b)
	return err
}

func writeJSONFrame(w io.Writer, v interface{}) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return writeFrame(w, b)
}

// writeMoveFile answers one item: a head, then for a file that is there its content (frames, an empty one last) and a tail.
func writeMoveFile(w io.Writer, root *os.Root, it moveItem, buf []byte) error {
	f, err := root.OpenFile(string(it.Path), os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if errors.Is(err, os.ErrNotExist) {
		return writeJSONFrame(w, fileHead{State: "gone"})
	}
	if err != nil {
		return writeJSONFrame(w, fileHead{State: "error", Error: err.Error()})
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return writeJSONFrame(w, fileHead{State: "error", Error: err.Error()})
	}
	if !st.Mode().IsRegular() {
		return writeJSONFrame(w, fileHead{State: "gone"})
	}
	h := fileHead{State: "ok", Size: st.Size(), Mtime: st.ModTime().UnixNano()}
	want := h.Size
	if !it.Whole {
		if h.Size != it.Size || h.Mtime != it.Mtime {
			h.State = "changed"
			return writeJSONFrame(w, h)
		}
		if it.Offset < 0 || it.Length < 0 || it.Offset > h.Size {
			return errors.New("invalid part of a file")
		}
		want = min(it.Length, h.Size-it.Offset)
		if _, err := f.Seek(it.Offset, io.SeekStart); err != nil {
			return err
		}
	}
	if err := writeJSONFrame(w, h); err != nil {
		return err
	}
	for want > 0 {
		n, err := f.Read(buf[:min(int64(len(buf)), want)])
		if n > 0 {
			if err := writeFrame(w, buf[:n]); err != nil {
				return err
			}
			want -= int64(n)
		}
		if err == io.EOF {
			break // cut while it was read: the tail says so
		}
		if err != nil {
			return err
		}
	}
	if err := writeFrame(w, nil); err != nil {
		return err
	}
	now, err := f.Stat()
	return writeJSONFrame(w, fileTail{Same: err == nil && want == 0 && now.Size() == h.Size && now.ModTime().UnixNano() == h.Mtime})
}

// ---------------------------------------------------------------- exports

// moveDump is the export of a site's database, made in the background: a large one takes longer than a request may last.
type moveDump struct {
	ID    string `json:"id"`
	State string `json:"state"` // running, ready, failed, none
	Size  int64  `json:"size"`
	Hash  string `json:"hash"`
	Error string `json:"error,omitempty"`
	file  string
	timer *time.Timer
}

type moveDumpBook struct {
	mu sync.Mutex
	m  map[string]*moveDump // by site: one at a time
}

func (b *moveDumpBook) forget(slug string, d *moveDump) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if d.timer != nil {
		d.timer.Stop()
	}
	if b.m[slug] == d {
		delete(b.m, slug)
	}
	os.RemoveAll(filepath.Dir(d.file))
}

func (b *moveDumpBook) open(slug, id string, offset int64) (*os.File, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	d := b.m[slug]
	if d == nil || id == "" || d.ID != id || d.State != "ready" {
		return nil, errors.New("this export is no longer there")
	}
	if offset < 0 || offset > d.Size {
		return nil, errors.New("invalid position")
	}
	d.timer.Reset(moveDumpKept)
	f, err := os.Open(d.file)
	if err != nil {
		return nil, err
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

// moveDumpCall starts an export (no id), says where one is at, or removes it (action drop).
func (a *Agent) moveDumpCall(slug, dbName, kind, action, id string) (moveDump, error) {
	if err := checkSlug(slug); err != nil {
		return moveDump{}, err
	}
	b := &a.moveDumps
	b.mu.Lock()
	cur := b.m[slug]
	if id != "" {
		var d moveDump
		if cur == nil || cur.ID != id {
			d = moveDump{ID: id, State: "none"}
			cur = nil
		} else {
			d = moveDump{ID: cur.ID, State: cur.State, Size: cur.Size, Hash: cur.Hash, Error: cur.Error}
			cur.timer.Reset(moveDumpKept)
		}
		b.mu.Unlock()
		if action == "drop" && cur != nil && d.State != "running" {
			b.forget(slug, cur)
		}
		return d, nil
	}
	defer b.mu.Unlock()
	if cur != nil && cur.State == "running" {
		return moveDump{ID: cur.ID, State: cur.State}, nil
	}
	if kind != "mariadb" && kind != "postgresql" {
		return moveDump{}, errors.New("unknown database type")
	}
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return moveDump{}, err
	}
	d := &moveDump{ID: hex.EncodeToString(raw), State: "running"}
	dir, err := a.stagingDir("move-" + slug + "-" + d.ID)
	if err != nil {
		return moveDump{}, err
	}
	d.file = filepath.Join(dir, "dump")
	if cur != nil {
		cur.timer.Stop()
		os.RemoveAll(filepath.Dir(cur.file))
	}
	if b.m == nil {
		b.m = map[string]*moveDump{}
	}
	b.m[slug] = d
	d.timer = time.AfterFunc(moveDumpKept, func() { a.moveDumpExpired(slug, d) })
	go func() {
		size, hash, err := a.writeMoveDump(slug, dbName, kind, d.file)
		b.mu.Lock()
		defer b.mu.Unlock()
		if err != nil {
			d.State, d.Error = "failed", err.Error()
			os.Remove(d.file)
			return
		}
		d.State, d.Size, d.Hash = "ready", size, hash
		d.timer.Reset(moveDumpKept)
	}()
	return moveDump{ID: d.ID, State: d.State}, nil
}

func (a *Agent) moveDumpExpired(slug string, d *moveDump) {
	a.moveDumps.mu.Lock()
	running := d.State == "running"
	if running {
		d.timer.Reset(moveDumpKept)
	}
	a.moveDumps.mu.Unlock()
	if !running {
		a.moveDumps.forget(slug, d)
	}
}

// writeMoveDump exports a database into file. A MariaDB export is compressed as it is written and must end as a complete
// one does; PostgreSQL compresses its own.
func (a *Agent) writeMoveDump(slug, dbName, kind, file string) (int64, string, error) {
	if kind == "postgresql" {
		if err := a.dumpPostgres(slug, file); err != nil {
			return 0, "", err
		}
	} else {
		if err := a.roomForDump(dbName, filepath.Dir(file)); err != nil {
			return 0, "", err
		}
		f, err := os.OpenFile(file, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			return 0, "", err
		}
		defer f.Close()
		zw, _ := gzip.NewWriterLevel(f, gzip.BestSpeed)
		tail := &tailWriter{w: zw}
		if err := a.dumpTo(dbName, tail); err != nil {
			return 0, "", err
		}
		if !bytes.Contains(tail.kept, dumpCompleted) {
			return 0, "", errors.New("the export of the database is not complete")
		}
		if err := zw.Close(); err != nil {
			return 0, "", err
		}
		if err := f.Close(); err != nil {
			return 0, "", err
		}
	}
	f, err := os.Open(file)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return n, hex.EncodeToString(h.Sum(nil)), err
}

// roomForDump refuses to start an export that could fill the disk of a server in use.
func (a *Agent) roomForDump(dbName, dir string) error {
	if !identRe.MatchString(dbName) {
		return errors.New("invalid database name")
	}
	lines, err := a.ask("SELECT COALESCE(SUM(data_length),0) FROM information_schema.tables WHERE table_schema=" + sqlString(dbName))
	if err != nil || len(lines) == 0 {
		return err
	}
	size, _ := strconv.ParseInt(lines[0], 10, 64)
	free, err := freeBytes(dir)
	if err == nil && free < size {
		return fmt.Errorf("not enough free disk space to export the database (%d MB needed, %d MB free)", size>>20, free>>20)
	}
	return nil
}

// tailWriter keeps the end of what goes through it.
type tailWriter struct {
	w    io.Writer
	kept []byte
}

func (t *tailWriter) Write(p []byte) (int, error) {
	const keep = 4096
	if len(p) >= keep {
		t.kept = append(t.kept[:0], p[len(p)-keep:]...)
	} else {
		t.kept = append(t.kept, p...)
		if over := len(t.kept) - keep; over > 0 {
			t.kept = append(t.kept[:0], t.kept[over:]...)
		}
	}
	return t.w.Write(p)
}
