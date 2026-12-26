package main

// Sealed streams of a transfer between two Navirack servers. What a site holds crosses the panel of the old server,
// its proxy and possibly a CDN: only the two ends can read it. The panel writes and reads the same format
// (apps/api/src/lib/seal.ts); testdata/seal.json keeps the two in step.
//
//	stream = salt (16 bytes) , chunk , chunk … , last chunk
//	chunk  = length of the sealed bytes (uint32, big endian; its top bit marks the last chunk) , sealed bytes
//
// The key of a stream is HMAC-SHA256(key, salt , context): a stream cannot be passed off as the answer to another
// request. Chunks are AES-256-GCM, numbered by their nonce, the mark of the last one authenticated: bytes changed, moved,
// repeated or missing are all refused.

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
)

const (
	sealChunk = 64 << 10
	sealSalt  = 16
	sealLast  = uint32(1) << 31
)

var errSealed = errors.New("sealed data refused: altered on the way, or sealed with another key")

func sealAEAD(key, salt []byte, context string) (cipher.AEAD, error) {
	if len(key) != 32 {
		return nil, errors.New("invalid transfer key")
	}
	h := hmac.New(sha256.New, key)
	h.Write(salt)
	h.Write([]byte(context))
	b, err := aes.NewCipher(h.Sum(nil))
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(b)
}

func sealNonce(n uint64) []byte {
	b := make([]byte, 12)
	binary.BigEndian.PutUint64(b[4:], n)
	return b
}

// sealWriter seals what is written to it. Close writes the last chunk: without it, the reader refuses the stream.
type sealWriter struct {
	w    io.Writer
	gcm  cipher.AEAD
	n    uint64
	buf  []byte
	out  []byte
	err  error
	done bool
}

func newSealWriter(w io.Writer, key []byte, context string) (*sealWriter, error) {
	salt := make([]byte, sealSalt)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	gcm, err := sealAEAD(key, salt, context)
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(salt); err != nil {
		return nil, err
	}
	return &sealWriter{w: w, gcm: gcm, buf: make([]byte, 0, sealChunk)}, nil
}

func (s *sealWriter) flush(last bool) error {
	size := uint32(len(s.buf) + s.gcm.Overhead())
	if last {
		size |= sealLast
	}
	s.out = binary.BigEndian.AppendUint32(s.out[:0], size)
	s.out = s.gcm.Seal(s.out, sealNonce(s.n), s.buf, s.out[:4])
	s.n++
	s.buf = s.buf[:0]
	_, s.err = s.w.Write(s.out)
	return s.err
}

func (s *sealWriter) Write(p []byte) (int, error) {
	total := len(p)
	for len(p) > 0 {
		if s.err != nil {
			return total - len(p), s.err
		}
		if len(s.buf) == sealChunk {
			if err := s.flush(false); err != nil {
				return total - len(p), err
			}
		}
		k := min(sealChunk-len(s.buf), len(p))
		s.buf = append(s.buf, p[:k]...)
		p = p[k:]
	}
	return total, nil
}

func (s *sealWriter) Close() error {
	if s.done || s.err != nil {
		return s.err
	}
	s.done = true
	return s.flush(true)
}

// sealReader gives back the bytes, each chunk checked before any of it is handed over. A stream cut short ends with
// io.ErrUnexpectedEOF, never with io.EOF.
type sealReader struct {
	r    io.Reader
	key  []byte
	ctx  string
	gcm  cipher.AEAD
	n    uint64
	buf  []byte
	rest []byte
	last bool
}

func newSealReader(r io.Reader, key []byte, context string) *sealReader {
	return &sealReader{r: r, key: key, ctx: context}
}

func (s *sealReader) full(b []byte) error {
	_, err := io.ReadFull(s.r, b)
	if err == io.EOF {
		return io.ErrUnexpectedEOF
	}
	return err
}

func (s *sealReader) Read(p []byte) (int, error) {
	if s.gcm == nil {
		salt := make([]byte, sealSalt)
		if err := s.full(salt); err != nil {
			return 0, err
		}
		gcm, err := sealAEAD(s.key, salt, s.ctx)
		if err != nil {
			return 0, err
		}
		s.gcm = gcm
	}
	for len(s.rest) == 0 {
		if s.last {
			return 0, io.EOF
		}
		var head [4]byte
		if err := s.full(head[:]); err != nil {
			return 0, err
		}
		size := binary.BigEndian.Uint32(head[:])
		last := size&sealLast != 0
		size &^= sealLast
		if size < uint32(s.gcm.Overhead()) || size > uint32(sealChunk+s.gcm.Overhead()) {
			return 0, errSealed
		}
		if cap(s.buf) < int(size) {
			s.buf = make([]byte, sealChunk+s.gcm.Overhead())
		}
		b := s.buf[:size]
		if err := s.full(b); err != nil {
			return 0, err
		}
		plain, err := s.gcm.Open(b[:0], sealNonce(s.n), b, head[:])
		if err != nil {
			return 0, errSealed
		}
		s.n++
		s.rest, s.last = plain, last
	}
	n := copy(p, s.rest)
	s.rest = s.rest[n:]
	return n, nil
}
