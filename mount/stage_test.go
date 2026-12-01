package main

import (
	"bytes"
	"io"
	"testing"
)

func TestStageFile(t *testing.T) {
	dir := t.TempDir()
	s := newStage(dir)
	defer s.Close()
	want := []byte{}
	put := func(b []byte, off int64) {
		if _, err := s.WriteAt(b, off); err != nil {
			t.Fatal(err)
		}
		if end := off + int64(len(b)); end > int64(len(want)) {
			want = append(want, make([]byte, end-int64(len(want)))...)
		}
		copy(want[off:], b)
	}
	check := func(what string) {
		if s.Size() != int64(len(want)) {
			t.Fatalf("%s: size %d, want %d", what, s.Size(), len(want))
		}
		got := make([]byte, len(want))
		if n, err := s.ReadAt(got, 0); n != len(want) || (err != nil && err != io.EOF) {
			t.Fatalf("%s: read %d %v", what, n, err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("%s: content differs", what)
		}
		var buf bytes.Buffer
		if err := s.CopyTo(&buf); err != nil || !bytes.Equal(buf.Bytes(), want) {
			t.Fatalf("%s: CopyTo differs (%v)", what, err)
		}
	}
	put([]byte("hello"), 0)
	put([]byte("world"), 100) // a hole reads as zeros
	check("small")
	if s.f != nil {
		t.Fatal("small file spilled")
	}
	s.Truncate(3)
	want = want[:3]
	check("truncated")
	s.Truncate(10)
	want = append(want, make([]byte, 7)...)
	check("extended")
	put(bytes.Repeat([]byte{7}, 2*stageMem), 5)
	check("spilled")
	if s.f == nil {
		t.Fatal("big file not on disk")
	}
	s.Truncate(4)
	want = want[:4]
	check("spilled, truncated")
}
