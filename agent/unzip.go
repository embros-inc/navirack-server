package main

// Reading a ZIP archive entry by entry. archive/zip loads the whole list of files first, and an archive can be made to
// list millions of them in a few megabytes: here one entry at a time is in memory, whatever their number.

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/flate"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"math"
	"os"
)

var errZip = errors.New("the .zip archive is damaged or incomplete: make it again, or send it again")

type zipEntry struct {
	name             string
	mode             os.FileMode
	encrypted        bool
	method           uint16
	crc              uint32
	packed, unpacked uint64
	offset           int64 // of its local header
}

// eachZipEntry calls fn for every entry of the archive, in the order of its directory.
func eachZipEntry(f io.ReaderAt, size int64, fn func(e zipEntry) error) error {
	start, length, base, err := zipDirectory(f, size)
	if err != nil {
		return err
	}
	r := bufio.NewReaderSize(io.NewSectionReader(f, start, length), 64<<10)
	le := binary.LittleEndian
	var head [46]byte
	var rest []byte
	for left := length; left >= int64(len(head)); {
		if _, err := io.ReadFull(r, head[:]); err != nil || le.Uint32(head[:]) != 0x02014b50 {
			return errZip
		}
		nameLen, extraLen, commentLen := int(le.Uint16(head[28:])), int(le.Uint16(head[30:])), int(le.Uint16(head[32:]))
		if n := nameLen + extraLen + commentLen; cap(rest) < n {
			rest = make([]byte, n)
		} else {
			rest = rest[:n]
		}
		if _, err := io.ReadFull(r, rest); err != nil {
			return errZip
		}
		left -= int64(len(head) + len(rest))
		h := zip.FileHeader{Name: string(rest[:nameLen]), CreatorVersion: le.Uint16(head[4:]), ExternalAttrs: le.Uint32(head[38:])}
		e := zipEntry{name: h.Name, mode: h.Mode(), encrypted: le.Uint16(head[8:])&1 != 0, method: le.Uint16(head[10:]), crc: le.Uint32(head[16:]),
			packed: uint64(le.Uint32(head[20:])), unpacked: uint64(le.Uint32(head[24:]))}
		offset := uint64(le.Uint32(head[42:]))
		// Sizes over 4 GB are in an extra field, in this order, each only when its own place is full.
		for extra := rest[nameLen : nameLen+extraLen]; len(extra) >= 4; {
			id, n := le.Uint16(extra), int(le.Uint16(extra[2:]))
			if extra = extra[4:]; n > len(extra) {
				break
			}
			if field := extra[:n]; id == 1 {
				for _, v := range []*uint64{&e.unpacked, &e.packed, &offset} {
					if *v != math.MaxUint32 {
						continue
					}
					if len(field) < 8 {
						return errZip
					}
					*v, field = le.Uint64(field), field[8:]
				}
			}
			extra = extra[n:]
		}
		if offset > uint64(size) || e.packed > uint64(size) || e.unpacked > math.MaxInt64 {
			return errZip
		}
		e.offset = base + int64(offset)
		if err := fn(e); err != nil {
			return err
		}
	}
	return nil
}

// zipDirectory finds the list of files at the end of the archive. base is what comes before the archive proper.
func zipDirectory(f io.ReaderAt, size int64) (start, length, base int64, err error) {
	le := binary.LittleEndian
	tail := make([]byte, min(size, 22+math.MaxUint16))
	if _, err := f.ReadAt(tail, size-int64(len(tail))); err != nil && err != io.EOF {
		return 0, 0, 0, err
	}
	at := bytes.LastIndex(tail, []byte("PK\x05\x06"))
	if at < 0 || at+22 > len(tail) {
		return 0, 0, 0, errZip
	}
	end := size - int64(len(tail)) + int64(at)
	dirSize, dirOffset := uint64(le.Uint32(tail[at+12:])), uint64(le.Uint32(tail[at+16:]))
	if le.Uint16(tail[at+10:]) == math.MaxUint16 || dirSize == math.MaxUint32 || dirOffset == math.MaxUint32 {
		var loc [20]byte
		if _, err := f.ReadAt(loc[:], end-20); err == nil && le.Uint32(loc[:]) == 0x07064b50 {
			var end64 [56]byte
			p := le.Uint64(loc[8:])
			if p > uint64(size) {
				return 0, 0, 0, errZip
			}
			if _, err := f.ReadAt(end64[:], int64(p)); err != nil || le.Uint32(end64[:]) != 0x06064b50 {
				return 0, 0, 0, errZip
			}
			dirSize, dirOffset, end = le.Uint64(end64[40:]), le.Uint64(end64[48:]), int64(p)
		}
	}
	if dirSize > uint64(end) || dirOffset > uint64(end) {
		return 0, 0, 0, errZip
	}
	start, length = end-int64(dirSize), int64(dirSize)
	if base = start - int64(dirOffset); base < 0 {
		return 0, 0, 0, errZip
	}
	return start, length, base, nil
}

// open reads the content of an entry, checked against its size and its checksum at the end.
func (e zipEntry) open(f io.ReaderAt) (io.Reader, error) {
	if e.encrypted {
		return nil, errors.New("this archive is protected by a password: make it again without one")
	}
	var head [30]byte
	if _, err := f.ReadAt(head[:], e.offset); err != nil || binary.LittleEndian.Uint32(head[:]) != 0x04034b50 {
		return nil, errZip
	}
	at := e.offset + 30 + int64(binary.LittleEndian.Uint16(head[26:])) + int64(binary.LittleEndian.Uint16(head[28:]))
	var r io.Reader = io.NewSectionReader(f, at, int64(e.packed))
	switch e.method {
	case zip.Store:
	case zip.Deflate:
		r = flate.NewReader(bufio.NewReader(r))
	default:
		return nil, errors.New("this .zip uses a compression that cannot be read here: make it again with the usual one, or as .tar.gz")
	}
	return &zipContent{r: r, e: e}, nil
}

type zipContent struct {
	r    io.Reader
	e    zipEntry
	n    uint64
	hash uint32
}

func (c *zipContent) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += uint64(n)
	c.hash = crc32.Update(c.hash, crc32.IEEETable, p[:n])
	if c.n > c.e.unpacked || (err == io.EOF && (c.n != c.e.unpacked || c.hash != c.e.crc)) {
		return n, errZip
	}
	if err != nil && err != io.EOF {
		return n, errZip
	}
	return n, err
}
