package main

import (
	"bytes"
	"crypto/sha256"
	"os"
	"strings"
	"testing"
)

// The Go and JS chunkers must cut at the same places. CDC_SAMPLE is a file; CDC_CUTS holds the
// "offset,length" lines that worker/src/cdc.js gives for it.
func TestMatchesJS(t *testing.T) {
	f, want := os.Getenv("CDC_SAMPLE"), os.Getenv("CDC_CUTS")
	if f == "" {
		t.Skip("set CDC_SAMPLE and CDC_CUTS")
	}
	b, _ := os.ReadFile(f)
	ps, err := cdcSplit(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, p := range ps {
		got = append(got, itoa(p.Off)+","+itoa(p.Len))
	}
	w, _ := os.ReadFile(want)
	if strings.TrimSpace(string(w)) != strings.Join(got, "\n") {
		t.Fatalf("cut points differ from JS")
	}
}

func itoa(n int64) string { return fmtInt(n) }

func fmtInt(n int64) string {
	if n == 0 {
		return "0"
	}
	var d []byte
	for ; n > 0; n /= 10 {
		d = append([]byte{byte('0' + n%10)}, d...)
	}
	return string(d)
}

// An insert in the middle changes only the chunks around it.
func TestInsertLocality(t *testing.T) {
	b := make([]byte, 96<<20)
	x := uint64(1)
	for i := range b {
		x ^= x << 13
		x ^= x >> 7
		x ^= x << 17
		b[i] = byte(x)
	}
	for _, rnd := range []bool{false, true} {
		for _, mid := range []int{len(b) / 2, len(b)/3 + 12345, len(b)/5 + 777} {
			checkInsert(t, b, mid, rnd)
		}
	}
}

func checkInsert(t *testing.T, b []byte, mid int, rnd bool) {
	ins := bytes.Repeat([]byte("new data "), 1<<20/9)
	if rnd {
		x := uint64(mid)
		for i := range ins {
			x ^= x << 13
			x ^= x >> 7
			x ^= x << 17
			ins[i] = byte(x >> 11)
		}
	}
	c := append(append(append([]byte{}, b[:mid]...), ins...), b[mid:]...)
	set := func(d []byte) map[[32]byte]int64 {
		ps, _ := cdcSplit(bytes.NewReader(d), int64(len(d)))
		m := map[[32]byte]int64{}
		for _, p := range ps {
			m[sha256.Sum256(d[p.Off:p.Off+p.Len])] = p.Len
		}
		return m
	}
	old, nw := set(b), set(c)
	var newBytes int64
	for h, n := range nw {
		if _, ok := old[h]; !ok {
			newBytes += n
		}
	}
	t.Logf("insert of %d bytes (random %v) at %d: %d new bytes to upload (%d chunks before)", len(ins), rnd, mid, newBytes, len(old))
	if newBytes > 10<<20 {
		t.Fatalf("too much to upload: %d", newBytes)
	}
}

// Writes "offset,length,sha256" lines for the file CDC_SAMPLE to CDC_DUMP. scripts/test-cdc-cross-client.mjs
// compares them with what the CLI, the Python SDK, the web app and the Worker cut from the same file.
func TestDumpChunks(t *testing.T) {
	f, out := os.Getenv("CDC_SAMPLE"), os.Getenv("CDC_DUMP")
	if f == "" || out == "" {
		t.Skip("set CDC_SAMPLE and CDC_DUMP")
	}
	b, err := os.ReadFile(f)
	if err != nil {
		t.Fatal(err)
	}
	ps, err := cdcSplit(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	var sb strings.Builder
	for _, p := range ps {
		sb.WriteString(itoa(p.Off) + "," + itoa(p.Len) + "," + p.Hash + "\n")
	}
	if err := os.WriteFile(out, []byte(sb.String()), 0o600); err != nil {
		t.Fatal(err)
	}
}
