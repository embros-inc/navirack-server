package main

// The new server's side of a transfer: it asks the old one for what it does not have yet (movesource.go) and puts it in
// place. Every call works for a time slice, then says whether it is done: the panel calls again, and a transfer cut
// anywhere (network, restart of either server) goes on from the files already there.
//
//	movePull      makes the files of the site the same as on the old server
//	moveDatabase  receives an export of the database and loads it
//	moveSettle    fits wp-config.php to this server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/maphash"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

const (
	moveSlice     = 30 * time.Minute // default length of a call
	moveBatch     = 64 << 20         // bytes asked for at once; a larger file comes in parts of this size
	moveBatchJSON = 600 << 10        // the old server refuses larger requests
	moveIdle      = 3 * time.Minute  // without a byte: the connection is given up
	moveTries     = 6                // in a row without anything received
	moveSpare     = int64(1) << 30   // free space left on the disk
)

var movePause = func(try int) time.Duration { return min(time.Second<<try, 30*time.Second) }

// permanentError: asking again would get the same answer.
type permanentError struct{ msg string }

func (e permanentError) Error() string { return e.msg }

// movePeer talks to the panel of the old server.
type movePeer struct {
	url, id, peer string
	env           int
	volume        string
	key           []byte
	client        *http.Client
}

func newMovePeer(m moveSpec) (*movePeer, error) {
	u, err := url.Parse(m.URL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return nil, errors.New("invalid address of the old server")
	}
	if len(m.Key) != 32 || !ticketRe.MatchString(m.Peer) || m.ID == "" {
		return nil, errors.New("invalid transfer key")
	}
	if err := assertPublicHost(u.Hostname()); err != nil {
		return nil, err
	}
	return &movePeer{url: strings.TrimRight(u.Scheme+"://"+u.Host+u.Path, "/") + "/transfer/v1/call", id: m.ID, peer: m.Peer, env: m.Remote, volume: m.Volume, key: m.Key,
		client: &http.Client{
			// No proxy: the guard on the address reached would only see the proxy's (as in downloadHTTPS).
			Transport:     &http.Transport{DialContext: guardedDialer().DialContext, TLSHandshakeTimeout: 30 * time.Second, ResponseHeaderTimeout: moveIdle, ForceAttemptHTTP2: true},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}}, nil
}

type peerBody struct {
	*sealReader
	close func()
}

func (b peerBody) Close() error { b.close(); return nil }

// moveIdleReader cuts a connection that stopped sending.
type moveIdleReader struct {
	r io.Reader
	t *time.Timer
}

func (r moveIdleReader) Read(p []byte) (int, error) {
	r.t.Reset(moveIdle)
	return r.r.Read(p)
}

// open sends one sealed request and returns its answer, opened as it is read. The answer is tied to this very request.
func (p *movePeer) open(op string, args map[string]interface{}) (io.ReadCloser, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return nil, err
	}
	nonce := hex.EncodeToString(raw)
	req := map[string]interface{}{"op": op, "env": p.env, "nonce": nonce, "peer": p.peer}
	if p.volume != "" {
		delete(req, "env")
		req["svc"], req["volume"] = p.env, p.volume
	}
	for k, v := range args {
		req[k] = v
	}
	plain, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	var body bytes.Buffer
	s, err := newSealWriter(&body, p.key, "request|"+p.id)
	if err != nil {
		return nil, err
	}
	if _, err := s.Write(plain); err != nil {
		return nil, err
	}
	if err := s.Close(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, p.url, &body)
	if err != nil {
		cancel()
		return nil, err
	}
	hr.Header.Set("Content-Type", "application/octet-stream")
	hr.Header.Set("X-Navirack-Transfer", p.id)
	res, err := p.client.Do(hr)
	if err != nil {
		cancel()
		return nil, fmt.Errorf("old server unreachable: %w", err)
	}
	if res.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		res.Body.Close()
		cancel()
		var r struct {
			Error string `json:"error"`
		}
		msg := fmt.Sprintf("HTTP %d", res.StatusCode)
		if json.Unmarshal(b, &r) == nil && r.Error != "" {
			msg = r.Error
		}
		switch c := res.StatusCode; {
		case c >= 500, c == 408, c == 425, c == 429:
			return nil, fmt.Errorf("old server busy: %s", msg)
		}
		return nil, permanentError{"old server: " + msg}
	}
	t := time.AfterFunc(moveIdle, cancel)
	return peerBody{newSealReader(moveIdleReader{res.Body, t}, p.key, "answer|"+nonce), func() { t.Stop(); cancel(); res.Body.Close() }}, nil
}

func (p *movePeer) json(op string, args map[string]interface{}, out interface{}) error {
	r, err := p.open(op, args)
	if err != nil {
		return err
	}
	defer r.Close()
	b, err := io.ReadAll(io.LimitReader(r, 1<<20))
	if err != nil {
		return err
	}
	return json.Unmarshal(b, out)
}

// moveRetry runs fn until it succeeds. The count of failures starts again whenever fn says it got something.
func moveRetry(fn func() (bool, error)) error {
	for try := 0; ; try++ {
		progressed, err := fn()
		if err == nil {
			return nil
		}
		var p permanentError
		if errors.As(err, &p) || errors.Is(err, syscall.ENOSPC) || errors.Is(err, errSealed) {
			return err
		}
		if progressed {
			try = 0
		}
		if try >= moveTries {
			return err
		}
		time.Sleep(movePause(try))
	}
}

type movePullResult struct {
	Done     bool  `json:"done"`
	Files    int64 `json:"files"`    // on the old server
	Bytes    int64 `json:"bytes"`    // on the old server
	Copied   int64 `json:"copied"`   // files received by this call
	Received int64 `json:"received"` // bytes received by this call
	Left     int64 `json:"left"`     // bytes still to receive
	Deleted  int64 `json:"deleted"`
	Skipped  int64 `json:"skipped"` // sockets, pipes, devices
	// Changed files were being written to while they were read: the next pass takes them again.
	Changed    int64    `json:"changed"`
	Unreadable []string `json:"unreadable"` // first ones
}

// moveNeed is a file to receive, with the rights it must have here.
type moveNeed struct {
	Path  []byte `json:"p"`
	Size  int64  `json:"s"`
	Mtime int64  `json:"m"`
	Mode  uint32 `json:"r"`
	UID   int    `json:"u"`
	GID   int    `json:"g"`
}

type puller struct {
	a     *Agent
	slug  string
	peer  *movePeer
	root  *os.Root
	res   movePullResult
	from  int // the sites' account on the old server
	total int64
	got   int64
}

func (a *Agent) movePull(x *Args) (movePullResult, error) {
	slug, m := x.EnvSlug, x.Move
	if m.Volume != "" {
		slug = x.SvcSlug
	}
	res := movePullResult{Unreadable: []string{}}
	peer, err := newMovePeer(m)
	if err != nil {
		return res, err
	}
	vol, _, err := a.moveRoot(x, true)
	if err != nil {
		return res, err
	}
	root, err := os.OpenRoot(vol)
	if err != nil {
		return res, err
	}
	defer root.Close()
	stage, err := a.stagingDir("move-in-" + slug)
	if err != nil {
		return res, err
	}
	defer os.RemoveAll(stage)
	slice := moveSlice
	if m.SliceS > 0 {
		slice = time.Duration(m.SliceS) * time.Second
	}
	deadline := time.Now().Add(slice)
	p := &puller{a: a, slug: slug, peer: peer, root: root, res: res}
	needs := filepath.Join(stage, "needs")
	a.progress.at(slug, "compare", -1)
	if err := moveRetry(func() (bool, error) { return false, p.compare(needs) }); err != nil {
		return p.res, err
	}
	if free, err := freeBytes(vol); err == nil && p.total > 0 && free < p.total+moveSpare {
		return p.res, fmt.Errorf("not enough free disk space on this server (%d MB needed, %d MB free)", (p.total+moveSpare)>>20, free>>20)
	}
	done, err := p.fetchAll(needs, deadline)
	p.res.Left = max(p.total-p.got, 0)
	if err != nil {
		return p.res, err
	}
	if done {
		_ = root.RemoveAll(moveWork)
	}
	p.res.Done = done
	return p.res, nil
}

// owner gives the account a file belongs to here: the sites' account may have another number on this server.
func (p *puller) owner(id int) int {
	if id == p.from && p.peer.volume == "" {
		return p.a.cfg.SiteUID
	}
	return id
}

func setAccess(root *os.Root, name string, fi os.FileInfo, mode uint32, uid, gid int) error {
	if u, g := ownerOf(fi); u != uid || g != gid {
		if err := root.Lchown(name, uid, gid); err != nil {
			return err
		}
	}
	if fi.Mode()&os.ModeSymlink != 0 || modeBits(fi.Mode()) == mode && fi.Mode()&os.ModeSetuid == 0 {
		return nil
	}
	m := os.FileMode(mode & 0o777)
	if mode&0o2000 != 0 {
		m |= os.ModeSetgid
	}
	if mode&0o1000 != 0 {
		m |= os.ModeSticky
	}
	return root.Chmod(name, m)
}

// compare reads the list of the old server beside the files here: folders and links are made at once, what the old
// server no longer has is removed, and the files to receive are written to needs.
func (p *puller) compare(needs string) error {
	p.total, p.res.Files, p.res.Bytes, p.res.Skipped = 0, 0, 0, 0
	r, err := p.peer.open("list", nil)
	if err != nil {
		return err
	}
	defer r.Close()
	f, err := os.OpenFile(needs, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	bw := bufio.NewWriter(f)
	out := json.NewEncoder(bw)
	in := bufio.NewScanner(r)
	in.Buffer(make([]byte, sealChunk), 1<<20) // a line is one name: nothing honest comes near this
	seed := maphash.MakeSeed()
	var dir *os.Root
	var dirPath string
	var known map[uint64]struct{}
	defer func() {
		if dir != nil {
			dir.Close()
		}
	}()
	// The folder is complete: what is here and was not in its lines is gone on the old server.
	finish := func() error {
		if dir == nil {
			return nil
		}
		n, err := removeUnknown(dir, dirPath == "", func(name string) bool { _, ok := known[maphash.String(seed, name)]; return ok })
		p.res.Deleted += n
		dir.Close()
		dir = nil
		return err
	}
	for {
		var e moveEntry
		if !in.Scan() {
			err := in.Err()
			if err == nil {
				err = io.ErrUnexpectedEOF
			}
			return fmt.Errorf("list of files: %w", err)
		}
		if err := json.Unmarshal(in.Bytes(), &e); err != nil {
			return fmt.Errorf("list of files: %w", err)
		}
		switch {
		case e.Head != nil:
			p.from = e.Head.SiteUID
		case e.End != nil:
			if err := finish(); err != nil {
				return err
			}
			// The end of the stream is authenticated too.
			if _, err := io.Copy(io.Discard, r); err != nil {
				return err
			}
			p.res.Files, p.res.Bytes, p.res.Skipped = e.End.Files, e.End.Bytes, e.End.Skipped
			return bw.Flush()
		case e.Dir != nil:
			if err := finish(); err != nil {
				return err
			}
			dirPath, known = string(e.Dir.Path), map[uint64]struct{}{}
			name := dirPath
			if name == "" {
				name = "."
			}
			if dir, err = p.root.OpenRoot(name); err != nil {
				dir = nil
				return err
			}
			fi, err := dir.Stat(".")
			if err != nil {
				return err
			}
			if err := setAccess(dir, ".", fi, e.Dir.Mode, p.owner(e.Dir.UID), p.owner(e.Dir.GID)); err != nil {
				return err
			}
		default:
			name := string(e.Name)
			if dir == nil || name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\x00") {
				return errors.New("list of files: invalid line")
			}
			if dirPath == "" && name == moveWork {
				continue
			}
			known[maphash.String(seed, name)] = struct{}{}
			need, err := p.fit(dir, name, &e)
			if err != nil {
				return err
			}
			if need {
				p.total += e.Size
				if err := out.Encode(moveNeed{Path: []byte(path.Join(dirPath, name)), Size: e.Size, Mtime: e.Mtime, Mode: e.Mode, UID: p.owner(e.UID), GID: p.owner(e.GID)}); err != nil {
					return err
				}
			}
		}
	}
}

// fit makes what can be made without the old server's bytes, and says whether the file must be received.
func (p *puller) fit(dir *os.Root, name string, e *moveEntry) (bool, error) {
	uid, gid := p.owner(e.UID), p.owner(e.GID)
	fi, err := dir.Lstat(name)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	here := err == nil
	switch e.Type {
	case "f":
		if here && fi.Mode().IsRegular() {
			if fi.Size() == e.Size && fi.ModTime().UnixNano() == e.Mtime {
				return false, setAccess(dir, name, fi, e.Mode&0o777, uid, gid)
			}
			return true, nil // replaced once received
		}
		if here {
			return true, dir.RemoveAll(name)
		}
		return true, nil
	case "d":
		if here && !fi.IsDir() {
			if err := dir.Remove(name); err != nil {
				return false, err
			}
			here = false
		}
		if !here {
			if err := dir.Mkdir(name, 0o700); err != nil {
				return false, err
			}
			if fi, err = dir.Lstat(name); err != nil {
				return false, err
			}
		}
		return false, setAccess(dir, name, fi, e.Mode, uid, gid)
	case "l":
		if here && fi.Mode()&os.ModeSymlink != 0 {
			if to, err := dir.Readlink(name); err == nil && to == string(e.Link) {
				return false, setAccess(dir, name, fi, 0, uid, gid)
			}
		}
		if here {
			if err := dir.RemoveAll(name); err != nil {
				return false, err
			}
		}
		if err := dir.Symlink(string(e.Link), name); err != nil {
			return false, err
		}
		return false, dir.Lchown(name, uid, gid)
	}
	return false, errors.New("list of files: unknown type")
}

func removeUnknown(dir *os.Root, top bool, known func(string) bool) (int64, error) {
	d, err := dir.Open(".")
	if err != nil {
		return 0, err
	}
	var extra []string
	for {
		names, err := d.Readdirnames(1000)
		for _, n := range names {
			if !known(n) && !(top && n == moveWork) {
				extra = append(extra, n)
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			d.Close()
			return 0, err
		}
	}
	d.Close()
	for _, n := range extra {
		if err := dir.RemoveAll(n); err != nil {
			return 0, err
		}
	}
	return int64(len(extra)), nil
}

// fetchAll receives the files of needs, by batches, until the deadline.
func (p *puller) fetchAll(needs string, deadline time.Time) (bool, error) {
	f, err := os.Open(needs)
	if err != nil {
		return false, err
	}
	defer f.Close()
	if err := p.root.MkdirAll(moveWork, 0o700); err != nil {
		return false, err
	}
	in := json.NewDecoder(bufio.NewReader(f))
	p.tell()
	var batch []moveNeed
	var size int64
	var chars int
	flush := func() error {
		err := p.fetchSmall(batch)
		batch, size, chars = batch[:0], 0, 0
		return err
	}
	for {
		var n moveNeed
		if err := in.Decode(&n); err == io.EOF {
			break
		} else if err != nil {
			return false, err
		}
		if n.Size > moveBatch {
			done, err := p.fetchLarge(n, deadline)
			if err != nil || !done {
				return false, err
			}
			continue
		}
		cost := len(n.Path)*4/3 + 100
		if len(batch) > 0 && (size+n.Size > moveBatch || chars+cost > moveBatchJSON || len(batch) == moveMaxItems) {
			if err := flush(); err != nil {
				return false, err
			}
			if time.Now().After(deadline) {
				return false, nil
			}
		}
		batch, size, chars = append(batch, n), size+n.Size, chars+cost
	}
	return true, flush()
}

func (p *puller) tell() {
	pct := 100
	if p.total > 0 {
		pct = int(p.got * 100 / p.total)
	}
	p.a.progress.at(p.slug, "files", pct)
}

func (p *puller) unreadable(n moveNeed, why string) {
	log.Printf("transfer to %s: %q cannot be read on the old server: %s", p.slug, n.Path, why)
	if len(p.res.Unreadable) < 20 {
		p.res.Unreadable = append(p.res.Unreadable, strings.ToValidUTF8(string(n.Path), "?"))
	}
}

// work names the file being received: the same version of the same file finds its first bytes again after a cut.
func (n moveNeed) work() string {
	h := sha256.Sum256(fmt.Appendf(nil, "%s\x00%d\x00%d", n.Path, n.Size, n.Mtime))
	return moveWork + "/" + hex.EncodeToString(h[:16])
}

// place gives the received file its rights and its date, then its name. A file that changed while it was read gets a date
// of its own: the next pass sees a difference and takes it again.
func (p *puller) place(n moveNeed, h fileHead, same bool) error {
	work := n.work()
	fi, err := p.root.Lstat(work)
	if err != nil {
		return err
	}
	if err := setAccess(p.root, work, fi, n.Mode&0o777, n.UID, n.GID); err != nil {
		return err
	}
	at := time.Unix(0, h.Mtime)
	if !same {
		at = at.Add(-time.Second)
		p.res.Changed++
	}
	if err := p.root.Chtimes(work, at, at); err != nil {
		return err
	}
	name := string(n.Path)
	if cur, err := p.root.Lstat(name); err == nil && cur.IsDir() {
		if err := p.root.RemoveAll(name); err != nil {
			return err
		}
	}
	if err := p.root.Rename(work, name); err != nil {
		return err
	}
	p.res.Copied++
	return nil
}

func readFrame(r io.Reader, buf []byte) ([]byte, error) {
	var head [4]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return nil, cut(err)
	}
	n := binary.BigEndian.Uint32(head[:])
	if n > uint32(len(buf)) {
		return nil, errors.New("invalid answer of the old server")
	}
	_, err := io.ReadFull(r, buf[:n])
	return buf[:n], cut(err)
}

func cut(err error) error {
	if err == io.EOF {
		return io.ErrUnexpectedEOF
	}
	return err
}

func readJSONFrame(r io.Reader, buf []byte, v interface{}) error {
	b, err := readFrame(r, buf)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

// receive writes the content frames of a file to f, and returns the tail. More than what was announced is refused: it
// would fill the disk.
func (p *puller) receive(r io.Reader, f *os.File, buf []byte, limit int64) (fileTail, error) {
	var t fileTail
	for {
		b, err := readFrame(r, buf)
		if err != nil {
			return t, err
		}
		if len(b) == 0 {
			return t, readJSONFrame(r, buf, &t)
		}
		if limit -= int64(len(b)); limit < 0 {
			return t, permanentError{"invalid answer of the old server"}
		}
		if _, err := f.Write(b); err != nil {
			return t, err
		}
		p.got += int64(len(b))
		p.res.Received += int64(len(b))
		p.tell()
	}
}

func (p *puller) fetchSmall(batch []moveNeed) error {
	buf := make([]byte, sealChunk)
	left := batch
	return moveRetry(func() (bool, error) {
		if len(left) == 0 {
			return true, nil
		}
		items := make([]moveItem, len(left))
		for i, n := range left {
			items[i] = moveItem{Path: n.Path, Whole: true}
		}
		r, err := p.peer.open("files", map[string]interface{}{"items": items})
		if err != nil {
			return false, err
		}
		defer r.Close()
		br := bufio.NewReaderSize(r, sealChunk)
		progressed := false
		for len(left) > 0 {
			before := p.got
			if err := p.receiveWhole(br, left[0], buf); err != nil {
				p.got = before
				return progressed, err
			}
			p.got = before + left[0].Size
			left, progressed = left[1:], true
		}
		return true, nil
	})
}

// receiveWhole takes a file as it is now, whatever its size became.
func (p *puller) receiveWhole(r io.Reader, n moveNeed, buf []byte) error {
	var h fileHead
	if err := readJSONFrame(r, buf, &h); err != nil {
		return err
	}
	switch h.State {
	case "gone":
		return nil // the next pass sees it
	case "error":
		p.unreadable(n, h.Error)
		return nil
	case "ok":
	default:
		return errors.New("invalid answer of the old server")
	}
	if h.Size > n.Size { // it grew since the list: the room was counted without that
		if free, err := freeBytes(p.root.Name()); err == nil && free < h.Size-n.Size+moveSpare {
			return permanentError{fmt.Sprintf("not enough free disk space on this server (%d MB needed, %d MB free)", (h.Size-n.Size+moveSpare)>>20, free>>20)}
		}
	}
	f, err := p.root.OpenFile(n.work(), os.O_CREATE|os.O_WRONLY|os.O_TRUNC|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	t, err := p.receive(r, f, buf, h.Size)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return p.place(n, h, t.Same)
}

// fetchLarge receives a file part by part, after the bytes already here. A file that keeps changing meanwhile is taken in
// one go, as it is.
func (p *puller) fetchLarge(n moveNeed, deadline time.Time) (bool, error) {
	buf := make([]byte, sealChunk)
	base := p.got
	whole := func() error {
		p.got = base
		return moveRetry(func() (bool, error) {
			p.got = base
			r, err := p.peer.open("files", map[string]interface{}{"items": []moveItem{{Path: n.Path, Whole: true}}})
			if err != nil {
				return false, err
			}
			defer r.Close()
			return false, p.receiveWhole(bufio.NewReaderSize(r, sealChunk), n, buf)
		})
	}
	f, err := p.root.OpenFile(n.work(), os.O_CREATE|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return false, err
	}
	defer f.Close()
	var h fileHead
	for {
		st, err := f.Stat()
		if err != nil {
			return false, err
		}
		if st.Size() > n.Size {
			if err := f.Truncate(0); err != nil {
				return false, err
			}
			continue
		}
		p.got = base + st.Size()
		if st.Size() == n.Size {
			h = fileHead{Size: n.Size, Mtime: n.Mtime}
			break
		}
		if time.Now().After(deadline) {
			return false, nil
		}
		state, same := "", false
		err = moveRetry(func() (bool, error) {
			at, err := f.Seek(0, io.SeekEnd)
			if err != nil {
				return false, err
			}
			p.got = base + at
			r, err := p.peer.open("files", map[string]interface{}{"items": []moveItem{{Path: n.Path, Offset: at, Length: moveBatch, Size: n.Size, Mtime: n.Mtime}}})
			if err != nil {
				return false, err
			}
			defer r.Close()
			br := bufio.NewReaderSize(r, sealChunk)
			if err := readJSONFrame(br, buf, &h); err != nil {
				return false, err
			}
			if state = h.State; state != "ok" {
				return true, nil
			}
			t, err := p.receive(br, f, buf, min(moveBatch, n.Size-at))
			same = t.Same
			return p.got > base+at, err
		})
		if err != nil {
			return false, err
		}
		switch {
		case state == "gone":
			p.got = base + n.Size
			return true, p.root.Remove(n.work())
		case state == "error":
			p.got = base + n.Size
			p.unreadable(n, h.Error)
			return true, p.root.Remove(n.work())
		case state == "changed", !same:
			f.Close()
			if err := whole(); err != nil {
				return false, err
			}
			p.got = base + n.Size
			return true, nil
		}
	}
	if err := f.Close(); err != nil {
		return false, err
	}
	return true, p.place(n, h, true)
}

// ---------------------------------------------------------------- database

type moveDatabaseResult struct {
	Done  bool   `json:"done"`
	Dump  string `json:"dump"` // to give back at the next call
	Bytes int64  `json:"bytes"`
}

var movePoll = 3 * time.Second

func (a *Agent) moveDatabase(slug, kind, dbName, user, password string, m moveSpec) (moveDatabaseResult, error) {
	res := moveDatabaseResult{Dump: m.Dump}
	peer, err := newMovePeer(m)
	if err != nil {
		return res, err
	}
	if kind != "mariadb" && kind != "postgresql" {
		return res, errors.New("unknown database type")
	}
	slice := moveSlice
	if m.SliceS > 0 {
		slice = time.Duration(m.SliceS) * time.Second
	}
	deadline := time.Now().Add(slice)
	var d moveDump
	ask := func(action, id string) error {
		return moveRetry(func() (bool, error) {
			d = moveDump{}
			return false, peer.json("dump", map[string]interface{}{"kind": kind, "action": action, "dump": id}, &d)
		})
	}
	a.progress.at(slug, "dump", -1)
	if err := ask("", m.Dump); err != nil {
		return res, err
	}
	for restarts := 0; d.State != "ready"; {
		switch d.State {
		case "running":
			res.Dump = d.ID
			if time.Now().After(deadline) {
				return res, nil
			}
			time.Sleep(movePoll)
			if err := ask("", d.ID); err != nil {
				return res, err
			}
		case "none": // the old server restarted, or the export waited too long
			if restarts++; restarts > 3 {
				return res, errors.New("the old server keeps losing the export of the database")
			}
			if err := ask("", ""); err != nil {
				return res, err
			}
		default:
			return res, permanentError{"old server: " + d.Error}
		}
	}
	res.Dump, res.Bytes = d.ID, d.Size
	if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(d.ID) {
		return res, errors.New("invalid answer of the old server")
	}
	stage, err := a.stagingDir("move-db-" + slug)
	if err != nil {
		return res, err
	}
	file := filepath.Join(stage, d.ID)
	if des, err := os.ReadDir(stage); err == nil {
		for _, de := range des {
			if de.Name() != d.ID {
				_ = os.RemoveAll(filepath.Join(stage, de.Name()))
			}
		}
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return res, err
	}
	defer f.Close()
	at, err := f.Seek(0, io.SeekEnd)
	if err != nil {
		return res, err
	}
	if free, err := freeBytes(stage); err == nil && free < d.Size-at+moveSpare {
		return res, fmt.Errorf("not enough free disk space on this server (%d MB needed, %d MB free)", (d.Size-at+moveSpare)>>20, free>>20)
	}
	late := errors.New("time slice over")
	err = moveRetry(func() (bool, error) {
		if at >= d.Size {
			return true, nil
		}
		from := at
		r, err := peer.open("dumpRead", map[string]interface{}{"dump": d.ID, "offset": at})
		if err != nil {
			return false, err
		}
		defer r.Close()
		buf := make([]byte, sealChunk)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				if at+int64(n) > d.Size {
					return false, permanentError{"invalid answer of the old server"}
				}
				if _, err := f.Write(buf[:n]); err != nil {
					return false, err
				}
				at += int64(n)
				a.progress.at(slug, "fetch", int(at*100/d.Size))
			}
			if err == io.EOF {
				if at < d.Size {
					return at > from, io.ErrUnexpectedEOF
				}
				return true, nil
			}
			if err != nil {
				return at > from, err
			}
			if time.Now().After(deadline) {
				return true, permanentError{late.Error()}
			}
		}
	})
	if err != nil {
		if err.Error() == late.Error() {
			return res, nil
		}
		return res, err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return res, err
	}
	a.progress.at(slug, "check", -1)
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return res, err
	}
	if hex.EncodeToString(h.Sum(nil)) != d.Hash {
		_ = os.Remove(file)
		return res, errors.New("the database received is not the one sent")
	}
	defer os.RemoveAll(stage)
	if kind == "postgresql" {
		a.progress.at(slug, "database", -1)
		if err := a.restorePostgres(slug, file); err != nil {
			return res, err
		}
	} else {
		if err := a.ownDatabase(dbName, user); err != nil {
			return res, err
		}
		if err := a.createDatabase(dbName, user, password); err != nil {
			return res, err
		}
		if err := a.recreateDatabase(dbName); err != nil {
			return res, err
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return res, err
		}
		if err := a.importAs(dbName, user, password, a.progress.file(slug, "database", f)); err != nil {
			return res, err
		}
	}
	res.Done = true
	_ = peer.json("dump", map[string]interface{}{"kind": kind, "action": "drop", "dump": d.ID}, &d)
	return res, nil
}

// ownDatabase refuses a database that is there without the account of this site: it belongs to something else.
func (a *Agent) ownDatabase(name, user string) error {
	if err := siteDatabaseNames(name, user); err != nil {
		return err
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot", "-N", "-B"},
		Stdin: strings.NewReader(fmt.Sprintf("SELECT 'taken' FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=%s AND NOT EXISTS (SELECT 1 FROM mysql.user WHERE User=%s);\n", sqlString(name), sqlString(user))), Timeout: time.Minute})
	if err != nil {
		return err
	}
	if strings.TrimSpace(string(out)) == "taken" {
		return fmt.Errorf("a database named %s is already on this server and is not this site's", name)
	}
	return nil
}

// ---------------------------------------------------------------- settings

type moveSettleResult struct {
	Config string `json:"config"` // changed, kept, none (no wp-config.php)
}

const moveHomeMark = " // navirack transfer: until the switch"
const moveAside = "// navirack transfer, set aside: "

var (
	moveHomeRe = regexp.MustCompile(`(?m)^define\( 'WP_HOME'.*` + regexp.QuoteMeta(moveHomeMark) + `\n`)
	// The site's own address, when it is written there: set aside meanwhile, PHP complains of a constant defined twice.
	moveOwnRe  = regexp.MustCompile(`(?m)^([ \t]*)(define\s*\(\s*['"]WP_(?:HOME|SITEURL)['"][^;\n]*;[ \t]*(?:(?://|#)[^\n]*)?\r?)$`)
	moveBackRe = regexp.MustCompile(`(?m)^([ \t]*)` + regexp.QuoteMeta(moveAside) + `(define[^\n]*)$`)
	phpOpenRe  = regexp.MustCompile(`^\s*<\?php[^\n]*\n`)
)

// settleWpConfig gives wp-config.php the database settings of this server, where it holds the former ones as they are (a
// value read from the environment needs nothing), and the address the site answers on until the switch.
func settleWpConfig(src []byte, before, after map[string]string, home string) []byte {
	out := moveBackRe.ReplaceAll(moveHomeRe.ReplaceAll(src, nil), []byte("$1$2"))
	for _, k := range []string{"DB_NAME", "DB_USER", "DB_PASSWORD", "DB_HOST"} {
		if before[k] == "" || after[k] == "" || before[k] == after[k] {
			continue
		}
		re := regexp.MustCompile(`(define\(\s*['"]` + k + `['"]\s*,\s*)('(?:[^'\\]|\\.)*'|"(?:[^"\\$]|\\.)*")(\s*\))`)
		out = re.ReplaceAllFunc(out, func(b []byte) []byte {
			g := re.FindSubmatch(b)
			if phpUnquote(string(g[2])) != before[k] {
				return b
			}
			return append(append(append([]byte{}, g[1]...), phpString(after[k])...), g[3]...)
		})
	}
	if home != "" {
		if at := phpOpenRe.FindIndex(out); at != nil {
			out = moveOwnRe.ReplaceAll(out, []byte("${1}"+moveAside+"${2}"))
			line := "define( 'WP_HOME', " + phpString(home) + " ); define( 'WP_SITEURL', " + phpString(home) + " );" + moveHomeMark + "\n"
			out = append(append(append([]byte{}, out[:at[1]]...), line...), out[at[1]:]...)
		}
	}
	return out
}

// phpUnquote reads a quoted PHP value.
func phpUnquote(s string) string {
	q := s[0]
	s = s[1 : len(s)-1]
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) && (s[i+1] == '\\' || s[i+1] == q || q == '"' && s[i+1] == '$') {
			i++
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func (a *Agent) moveSettle(slug string, m moveSpec) (moveSettleResult, error) {
	vol, err := a.volumePath(slug)
	if err != nil {
		return moveSettleResult{}, err
	}
	root, err := os.OpenRoot(vol)
	if err != nil {
		return moveSettleResult{}, err
	}
	defer root.Close()
	const name = "wp-config.php"
	fi, err := root.Lstat(name)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > 1<<20 {
		return moveSettleResult{Config: "none"}, nil
	}
	src, err := root.ReadFile(name)
	if err != nil {
		return moveSettleResult{}, err
	}
	out := settleWpConfig(src, m.Before, m.After, m.Home)
	if bytes.Equal(src, out) {
		return moveSettleResult{Config: "kept"}, nil
	}
	uid, gid := ownerOf(fi)
	if err := root.MkdirAll(moveWork, 0o700); err != nil {
		return moveSettleResult{}, err
	}
	defer root.RemoveAll(moveWork)
	work := moveWork + "/config"
	if err := root.WriteFile(work, out, 0o600); err != nil {
		return moveSettleResult{}, err
	}
	if err := root.Lchown(work, uid, gid); err != nil {
		return moveSettleResult{}, err
	}
	if err := root.Chmod(work, fi.Mode().Perm()); err != nil {
		return moveSettleResult{}, err
	}
	return moveSettleResult{Config: "changed"}, root.Rename(work, name)
}
