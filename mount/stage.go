package main

import (
	"io"
	"io/fs"
	"os"
	"time"
)

// stageMem is how big a file being written can grow in memory before its local copy moves to a
// file in the stage folder. Most files a clone or an install writes are far smaller, and keeping
// them in memory saves creating, writing, reading back and deleting a temporary file for each,
// which on a busy machine all contend for the one stage folder.
const stageMem = 1 << 20

// stageFile is the local copy of a file open for writing: in memory, or on disk once it is big.
type stageFile struct {
	dir   string
	mem   []byte
	f     *os.File
	mtime time.Time
}

func newStage(dir string) *stageFile { return &stageFile{dir: dir, mtime: time.Now()} }

func (s *stageFile) spill(size int64) error {
	if s.f != nil || size <= stageMem {
		return nil
	}
	f, err := os.CreateTemp(s.dir, "w-*")
	if err != nil {
		return err
	}
	if _, err := f.Write(s.mem); err != nil {
		f.Close()
		os.Remove(f.Name())
		return err
	}
	s.f, s.mem = f, nil
	return nil
}

func (s *stageFile) ReadAt(b []byte, off int64) (int, error) {
	if s.f != nil {
		return s.f.ReadAt(b, off)
	}
	if off >= int64(len(s.mem)) {
		return 0, io.EOF
	}
	n := copy(b, s.mem[off:])
	if n < len(b) {
		return n, io.EOF
	}
	return n, nil
}

func (s *stageFile) WriteAt(b []byte, off int64) (int, error) {
	s.mtime = time.Now()
	end := off + int64(len(b))
	if err := s.spill(end); err != nil {
		return 0, err
	}
	if s.f != nil {
		return s.f.WriteAt(b, off)
	}
	if end > int64(len(s.mem)) {
		s.grow(end)
	}
	return copy(s.mem[off:], b), nil
}

func (s *stageFile) grow(size int64) {
	if size <= int64(cap(s.mem)) {
		old := len(s.mem)
		s.mem = s.mem[:size]
		clear(s.mem[old:])
		return
	}
	m := make([]byte, size, max(size, 2*int64(cap(s.mem))))
	copy(m, s.mem)
	s.mem = m
}

func (s *stageFile) Truncate(size int64) error {
	s.mtime = time.Now()
	if err := s.spill(size); err != nil {
		return err
	}
	if s.f != nil {
		return s.f.Truncate(size)
	}
	if size < int64(len(s.mem)) {
		s.mem = s.mem[:size]
	} else {
		s.grow(size)
	}
	return nil
}

func (s *stageFile) Size() int64 {
	if s.f != nil {
		if st, err := s.f.Stat(); err == nil {
			return st.Size()
		}
		return 0
	}
	return int64(len(s.mem))
}

// ModTime is when the copy last changed (the time a local file would show).
func (s *stageFile) ModTime() time.Time {
	if s.f != nil {
		if st, err := s.f.Stat(); err == nil {
			return st.ModTime()
		}
	}
	return s.mtime
}

// Stat returns the size and modification time of the copy.
func (s *stageFile) Stat() (fs.FileInfo, error) {
	if s.f != nil {
		return s.f.Stat()
	}
	return memInfo{int64(len(s.mem)), s.mtime}, nil
}

// CopyTo writes the whole copy to w (copy_file_range on Linux when both are files).
func (s *stageFile) CopyTo(w io.Writer) error {
	if s.f != nil {
		if _, err := s.f.Seek(0, io.SeekStart); err != nil {
			return err
		}
		_, err := io.Copy(w, s.f)
		return err
	}
	_, err := w.Write(s.mem)
	return err
}

func (s *stageFile) Close() {
	if s.f != nil {
		s.f.Close()
		os.Remove(s.f.Name())
		s.f = nil
	}
	s.mem = nil
}

type memInfo struct {
	size  int64
	mtime time.Time
}

func (m memInfo) Name() string       { return "" }
func (m memInfo) Size() int64        { return m.size }
func (m memInfo) Mode() fs.FileMode  { return 0o600 }
func (m memInfo) ModTime() time.Time { return m.mtime }
func (m memInfo) IsDir() bool        { return false }
func (m memInfo) Sys() any           { return nil }
