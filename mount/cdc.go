package main

// Content-defined chunking (FastCDC with normalized chunking, 32-bit gear hash), the same as
// worker/src/cdc.js. A cut point depends only on the last 32 bytes before it, so inserting or
// deleting bytes changes only the chunks around the edit, and the chunks after it keep their hashes.

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
)

const (
	cdcMin = 256 << 10
	cdcAvg = 1 << 20
	cdcMax = 4 << 20
)

var gear [256]uint32

func init() {
	x := uint32(0x9e3779b9)
	for i := range gear {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		gear[i] = x
	}
}

const (
	maskS = ^uint32(0) >> (32 - 22) << (32 - 22)
	maskL = ^uint32(0) >> (32 - 18) << (32 - 18)
)

// cdcCut returns the length of the next chunk at the start of b. b must hold cdcMax bytes, or
// all the rest of the data.
func cdcCut(b []byte) int { return cdcCutG(b, &gear) }

// cdcCutG cuts with the gear table g. An end-to-end encrypted drive uses a table derived from its key
// (driveCrypt.gear), so chunk lengths don't reveal which known files the drive holds.
func cdcCutG(b []byte, g *[256]uint32) int {
	n := len(b)
	if n <= cdcMin {
		return n
	}
	if n > cdcMax {
		n = cdcMax
	}
	normal := min(cdcAvg, n)
	var h uint32
	i := cdcMin
	for ; i < normal; i++ {
		h = h<<1 + g[b[i]]
		if h&maskS == 0 {
			return i + 1
		}
	}
	for ; i < n; i++ {
		h = h<<1 + g[b[i]]
		if h&maskL == 0 {
			return i + 1
		}
	}
	return n
}

// cdcPiece is one chunk of a file being uploaded.
type cdcPiece struct {
	Off, Len int64
	Hash     string // sha256 of the bytes, hex
}

// cdcSplit reads r (size bytes) once and returns its chunks with their hashes.
func cdcSplit(r io.ReaderAt, size int64) ([]cdcPiece, error) { return cdcSplitG(r, size, &gear) }

func cdcSplitG(r io.ReaderAt, size int64, g *[256]uint32) ([]cdcPiece, error) {
	var out []cdcPiece
	buf := make([]byte, 2*cdcMax)
	start, end := int64(0), int64(0) // buf[0:end-start] holds the file bytes start..end
	for start < size {
		if end-start < cdcMax && end < size {
			want := min(int64(len(buf))-(end-start), size-end)
			k, err := r.ReadAt(buf[end-start:end-start+want], end)
			if int64(k) < want && err != nil {
				return nil, err
			}
			end += int64(k)
		}
		n := cdcCutG(buf[:end-start], g)
		h := sha256.Sum256(buf[:n])
		out = append(out, cdcPiece{start, int64(n), hex.EncodeToString(h[:])})
		copy(buf, buf[n:end-start])
		start += int64(n)
	}
	return out, nil
}
