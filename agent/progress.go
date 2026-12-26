package main

// Where a long call on a site is at (siteWrites: backup, restore, import…): the panel asks for it while the call runs
// (siteProgress) and shows the step, with a percentage when it can be told. Kept in memory, forgotten when the call ends.

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"sync"
	"sync/atomic"
)

type siteProgress struct {
	Phase   string `json:"phase"`   // "" when nothing is under way
	Percent *int   `json:"percent"` // of this phase; null when unknown
}

type progressBook struct {
	mu sync.Mutex
	m  map[string]siteProgress
}

// at says which phase the call on a site has reached. percent below 0: unknown.
func (b *progressBook) at(slug, phase string, percent int) {
	p := siteProgress{Phase: phase}
	if percent >= 0 {
		percent = min(percent, 100)
		p.Percent = &percent
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.m == nil {
		b.m = map[string]siteProgress{}
	}
	b.m[slug] = p
}

// step enters a phase and returns the function that tells how far it is.
func (b *progressBook) step(slug, phase string) func(done, total int64) {
	b.at(slug, phase, -1)
	return func(done, total int64) {
		if total > 0 {
			b.at(slug, phase, int(done*100/total))
		}
	}
}

func (b *progressBook) get(slug string) siteProgress {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.m[slug]
}

func (b *progressBook) end(slug string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.m, slug)
}

// reader counts what is read of a content of a known size; without a size the phase has no percentage.
func (b *progressBook) reader(slug, phase string, r io.Reader, size int64) io.Reader {
	b.at(slug, phase, -1)
	if size <= 0 {
		return r
	}
	b.at(slug, phase, 0)
	return &countedReader{r: r, size: size, tell: func(pct int) { b.at(slug, phase, pct) }}
}

// file is reader for a file, over its whole size.
func (b *progressBook) file(slug, phase string, f *os.File) io.Reader {
	var size int64
	if fi, err := f.Stat(); err == nil {
		size = fi.Size()
	}
	return b.reader(slug, phase, f, size)
}

type countedReader struct {
	r    io.Reader
	size int64
	n    atomic.Int64
	last int
	tell func(int)
}

func (c *countedReader) Read(p []byte) (int, error) {
	k, err := c.r.Read(p)
	if pct := int(c.n.Add(int64(k)) * 100 / c.size); pct != c.last {
		c.last = pct
		c.tell(pct)
	}
	return k, err
}

// resticOutput keeps what restic prints with --json, except its progress lines: those are read as they come.
type resticOutput struct {
	kept, line bytes.Buffer
	tell       func(int)
}

func (o *resticOutput) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) > 0 {
		i := bytes.IndexByte(p, '\n')
		if i < 0 {
			o.line.Write(p)
			break
		}
		o.line.Write(p[:i+1])
		p = p[i+1:]
		o.flush()
	}
	return n, nil
}

func (o *resticOutput) flush() {
	defer o.line.Reset()
	var m struct {
		Type    string  `json:"message_type"`
		Percent float64 `json:"percent_done"`
	}
	if bytes.Contains(o.line.Bytes(), []byte(`"status"`)) && json.Unmarshal(o.line.Bytes(), &m) == nil && m.Type == "status" {
		o.tell(int(m.Percent * 100))
		return
	}
	o.kept.Write(o.line.Bytes())
}

func (o *resticOutput) bytes() []byte {
	o.flush()
	return o.kept.Bytes()
}
