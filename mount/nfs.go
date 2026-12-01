package main

// NFS front end. macOS has no FUSE without a third-party kernel extension, so on a Mac the mount
// program serves the same file system as a local NFSv3 server on 127.0.0.1 and the system's own
// NFS client mounts it. Every call goes through go-fuse's node bridge with no kernel attached, so
// the node code (journal, write-back, caches, change feed) is the same as on Linux.
//
// Writes: the server answers WRITE as UNSTABLE and keeps the file open between WRITE calls. The
// client sends COMMIT on close() and fsync(), and COMMIT puts the file in the journal. If this
// program dies before a COMMIT, the restarted server has a new write verifier, so the client sends
// the uncommitted data again: a close() that returned is never lost.

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	billy "github.com/go-git/go-billy/v5"
	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	nfs "github.com/willscott/go-nfs"
	nfsfile "github.com/willscott/go-nfs/file"
)

// A file opened for writing stays open this long after its last WRITE or COMMIT.
const nfsIdleClose = 3 * time.Second

type nfsFS struct {
	f    *FS
	raw  fuse.RawFileSystem
	mu   sync.Mutex
	open map[string]*nfsOpen // files open for writing, by path
	rd   map[string]*nfsOpen // files open for reading, by path: one handle across READ calls, so
	// the node sees sequential reads as such
	trace func(p string, off int64, n int) // with REMOTESSD_NFS_TRACE: what clients read, per file
}

type nfsOpen struct {
	id, fh uint64
	used   time.Time
	ver    [3]uint64 // size and mtime when a read handle was opened: a newer version needs a new handle
}

func newNFSFS(f *FS, ttl time.Duration) *nfsFS {
	raw := fs.NewNodeFS(f.root, &fs.Options{EntryTimeout: &ttl, AttrTimeout: &ttl, NullPermissions: true, UID: f.uid, GID: f.gid})
	x := &nfsFS{f: f, raw: raw, open: map[string]*nfsOpen{}, rd: map[string]*nfsOpen{}}
	go x.reap()
	return x
}

func clean(p string) string { return path.Clean("/" + p) }

func errOf(st fuse.Status) error {
	if st.Ok() {
		return nil
	}
	return syscall.Errno(st)
}

func (x *nfsFS) hdr(id uint64) fuse.InHeader {
	return fuse.InHeader{NodeId: id, Caller: fuse.Caller{Owner: fuse.Owner{Uid: x.f.uid, Gid: x.f.gid}}}
}

// walk looks up each part of p from the root and returns the node id and attributes of the last.
func (x *nfsFS) walk(p string) (uint64, fuse.Attr, error) {
	p = clean(p)
	if p == "/" {
		var out fuse.AttrOut
		st := x.raw.GetAttr(nil, &fuse.GetAttrIn{InHeader: x.hdr(1)}, &out)
		return 1, out.Attr, errOf(st)
	}
	id, attr := uint64(1), fuse.Attr{}
	for _, name := range strings.Split(p[1:], "/") {
		var out fuse.EntryOut
		h := x.hdr(id)
		if st := x.raw.Lookup(nil, &h, name, &out); !st.Ok() {
			return 0, attr, errOf(st)
		}
		if out.NodeId == 0 {
			return 0, attr, syscall.ENOENT
		}
		id, attr = out.NodeId, out.Attr
	}
	return id, attr, nil
}

func (x *nfsFS) parent(p string) (uint64, string, error) {
	p = clean(p)
	id, a, err := x.walk(path.Dir(p))
	if err == nil && a.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		err = syscall.ENOTDIR
	}
	return id, path.Base(p), err
}

// release closes the files open for writing at p or below it, so a rename or delete acts on what
// was written.
func (x *nfsFS) release(p string) {
	p = clean(p)
	x.mu.Lock()
	var hs []*nfsOpen
	for k, h := range x.open {
		if k == p || strings.HasPrefix(k, p+"/") || p == "/" {
			hs = append(hs, h)
			delete(x.open, k)
		}
	}
	for k, h := range x.rd {
		if k == p || strings.HasPrefix(k, p+"/") || p == "/" {
			hs = append(hs, h)
			delete(x.rd, k)
		}
	}
	x.mu.Unlock()
	for _, h := range hs {
		x.raw.Release(nil, &fuse.ReleaseIn{InHeader: x.hdr(h.id), Fh: h.fh})
	}
}

func (x *nfsFS) reap() {
	for range time.Tick(time.Second) {
		x.mu.Lock()
		var idle []string
		for k, h := range x.open {
			if time.Since(h.used) > nfsIdleClose {
				idle = append(idle, k)
			}
		}
		for k, h := range x.rd {
			if time.Since(h.used) > nfsIdleClose {
				idle = append(idle, k)
			}
		}
		x.mu.Unlock()
		for _, k := range idle {
			x.release(k)
		}
	}
}

// writer returns the open write handle for p, opening the file if needed.
func (x *nfsFS) writer(p string) (*nfsOpen, error) {
	p = clean(p)
	x.mu.Lock()
	h := x.open[p]
	if h != nil {
		h.used = time.Now()
	}
	x.mu.Unlock()
	if h != nil {
		return h, nil
	}
	id, _, err := x.walk(p)
	if err != nil {
		return nil, err
	}
	var out fuse.OpenOut
	if st := x.raw.Open(nil, &fuse.OpenIn{InHeader: x.hdr(id), Flags: syscall.O_RDWR}, &out); !st.Ok() {
		return nil, errOf(st)
	}
	return x.keep(p, id, out.Fh), nil
}

func (x *nfsFS) keep(p string, id, fh uint64) *nfsOpen {
	h := &nfsOpen{id: id, fh: fh, used: time.Now()}
	x.mu.Lock()
	old := x.open[p]
	x.open[p] = h
	x.mu.Unlock()
	if old != nil {
		x.raw.Release(nil, &fuse.ReleaseIn{InHeader: x.hdr(old.id), Fh: old.fh})
	}
	return h
}

// WriteAt and Commit are the go-nfs hooks for UNSTABLE writes (see the comment at the top).
func (x *nfsFS) WriteAt(p string, data []byte, off int64) (int, error) {
	h, err := x.writer(p)
	if err != nil {
		return 0, err
	}
	n, st := x.raw.Write(nil, &fuse.WriteIn{InHeader: x.hdr(h.id), Fh: h.fh, Offset: uint64(off), Size: uint32(len(data))}, data)
	return int(n), errOf(st)
}

func (x *nfsFS) Commit(p string) error {
	p = clean(p)
	x.mu.Lock()
	h := x.open[p]
	if h != nil {
		h.used = time.Now()
	}
	x.mu.Unlock()
	if h == nil {
		return nil
	}
	return errOf(x.raw.Fsync(nil, &fuse.FsyncIn{InHeader: x.hdr(h.id), Fh: h.fh}))
}

// billy.Filesystem

func (x *nfsFS) Create(p string) (billy.File, error) {
	return x.OpenFile(p, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o644)
}

func (x *nfsFS) Open(p string) (billy.File, error) { return x.OpenFile(p, os.O_RDONLY, 0) }

func (x *nfsFS) OpenFile(p string, flag int, perm os.FileMode) (billy.File, error) {
	p = clean(p)
	id, attr, err := x.walk(p)
	if err == nil && flag&os.O_CREATE != 0 && flag&os.O_EXCL != 0 {
		return nil, os.ErrExist
	}
	if err == syscall.ENOENT && flag&os.O_CREATE != 0 {
		pid, name, err := x.parent(p)
		if err != nil {
			return nil, err
		}
		var out fuse.CreateOut
		in := &fuse.CreateIn{InHeader: x.hdr(pid), Flags: uint32(flag & (os.O_RDWR | os.O_WRONLY | os.O_EXCL | os.O_TRUNC)), Mode: syscall.S_IFREG | uint32(perm.Perm())}
		if st := x.raw.Create(nil, in, name, &out); !st.Ok() {
			if st == fuse.Status(syscall.EEXIST) {
				return nil, os.ErrExist
			}
			return nil, errOf(st)
		}
		x.keep(p, out.NodeId, out.Fh)
		return &nfsFile{x: x, name: p, id: out.NodeId, fh: out.Fh, kept: true}, nil
	}
	if err != nil {
		return nil, err
	}
	if flag&(os.O_WRONLY|os.O_RDWR) != 0 {
		if flag&os.O_TRUNC != 0 {
			x.release(p)
			var out fuse.OpenOut
			if st := x.raw.Open(nil, &fuse.OpenIn{InHeader: x.hdr(id), Flags: syscall.O_RDWR | syscall.O_TRUNC}, &out); !st.Ok() {
				return nil, errOf(st)
			}
			x.keep(p, id, out.Fh)
			return &nfsFile{x: x, name: p, id: id, fh: out.Fh, kept: true}, nil
		}
		h, err := x.writer(p)
		if err != nil {
			return nil, err
		}
		return &nfsFile{x: x, name: p, id: h.id, fh: h.fh, kept: true}, nil
	}
	// A read of a file still open for writing reads what was written.
	x.mu.Lock()
	h := x.open[p]
	x.mu.Unlock()
	if h != nil {
		return &nfsFile{x: x, name: p, id: h.id, fh: h.fh, kept: true}, nil
	}
	ver := [3]uint64{attr.Size, attr.Mtime, uint64(attr.Mtimensec)}
	x.mu.Lock()
	if r := x.rd[p]; r != nil && r.id == id && r.ver == ver {
		r.used = time.Now()
		x.mu.Unlock()
		return &nfsFile{x: x, name: p, id: id, fh: r.fh, kept: true}, nil
	}
	x.mu.Unlock()
	var out fuse.OpenOut
	if st := x.raw.Open(nil, &fuse.OpenIn{InHeader: x.hdr(id), Flags: syscall.O_RDONLY}, &out); !st.Ok() {
		return nil, errOf(st)
	}
	x.mu.Lock()
	old := x.rd[p]
	x.rd[p] = &nfsOpen{id: id, fh: out.Fh, used: time.Now(), ver: ver}
	x.mu.Unlock()
	if old != nil {
		x.raw.Release(nil, &fuse.ReleaseIn{InHeader: x.hdr(old.id), Fh: old.fh})
	}
	return &nfsFile{x: x, name: p, id: id, fh: out.Fh, kept: true}, nil
}

func (x *nfsFS) Stat(p string) (os.FileInfo, error) { return x.Lstat(p) }

func (x *nfsFS) Lstat(p string) (os.FileInfo, error) {
	_, a, err := x.walk(p)
	if err != nil {
		return nil, err
	}
	return &nfsInfo{name: path.Base(clean(p)), a: a}, nil
}

func (x *nfsFS) Rename(from, to string) error {
	x.release(from)
	x.release(to)
	fp, fname, err := x.parent(from)
	if err != nil {
		return err
	}
	tp, tname, err := x.parent(to)
	if err != nil {
		return err
	}
	return errOf(x.raw.Rename(nil, &fuse.RenameIn{InHeader: x.hdr(fp), Newdir: tp}, fname, tname))
}

func (x *nfsFS) Remove(p string) error {
	x.release(p)
	_, a, err := x.walk(p)
	if err != nil {
		return err
	}
	pid, name, err := x.parent(p)
	if err != nil {
		return err
	}
	h := x.hdr(pid)
	if a.Mode&syscall.S_IFMT == syscall.S_IFDIR {
		return errOf(x.raw.Rmdir(nil, &h, name))
	}
	return errOf(x.raw.Unlink(nil, &h, name))
}

func (x *nfsFS) Join(elem ...string) string { return path.Join(elem...) }

func (x *nfsFS) TempFile(dir, prefix string) (billy.File, error) {
	return x.OpenFile(path.Join(dir, prefix+randHex(6)), os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
}

func (x *nfsFS) ReadDir(p string) ([]os.FileInfo, error) {
	p = clean(p)
	id, _, err := x.walk(p)
	if err != nil {
		return nil, err
	}
	// The walk put every part of the path in the inode tree; the listing comes from the node itself.
	in := x.f.root.EmbeddedInode()
	if p != "/" {
		for _, name := range strings.Split(p[1:], "/") {
			if in = in.GetChild(name); in == nil {
				return nil, syscall.ENOENT
			}
		}
	}
	nd, ok := in.Operations().(*node)
	if !ok {
		return nil, syscall.ENOTDIR
	}
	ds, e := nd.Readdir(context.Background())
	if e != 0 {
		return nil, e
	}
	defer ds.Close()
	var out []os.FileInfo
	for ds.HasNext() {
		de, e := ds.Next()
		if e != 0 {
			return nil, e
		}
		var eo fuse.EntryOut
		h := x.hdr(id)
		if st := x.raw.Lookup(nil, &h, de.Name, &eo); !st.Ok() || eo.NodeId == 0 {
			continue // removed since the listing
		}
		out = append(out, &nfsInfo{name: de.Name, a: eo.Attr})
	}
	return out, nil
}

func (x *nfsFS) MkdirAll(p string, perm os.FileMode) error {
	if _, a, err := x.walk(p); err == nil {
		if a.Mode&syscall.S_IFMT == syscall.S_IFDIR {
			return nil
		}
		return os.ErrExist
	}
	pid, name, err := x.parent(p)
	if err != nil {
		return err
	}
	var out fuse.EntryOut
	return errOf(x.raw.Mkdir(nil, &fuse.MkdirIn{InHeader: x.hdr(pid), Mode: uint32(perm.Perm())}, name, &out))
}

func (x *nfsFS) Symlink(target, link string) error {
	pid, name, err := x.parent(link)
	if err != nil {
		return err
	}
	var out fuse.EntryOut
	h := x.hdr(pid)
	return errOf(x.raw.Symlink(nil, &h, target, name, &out))
}

func (x *nfsFS) Readlink(p string) (string, error) {
	id, _, err := x.walk(p)
	if err != nil {
		return "", err
	}
	h := x.hdr(id)
	b, st := x.raw.Readlink(nil, &h)
	return string(b), errOf(st)
}

func (x *nfsFS) Chroot(string) (billy.Filesystem, error) { return nil, billy.ErrNotSupported }
func (x *nfsFS) Root() string                            { return "/" }

func (x *nfsFS) setattr(p string, in *fuse.SetAttrIn) error {
	id, _, err := x.walk(p)
	if err != nil {
		return err
	}
	x.mu.Lock()
	if h := x.open[clean(p)]; h != nil && in.Valid&fuse.FATTR_SIZE != 0 {
		in.Valid |= fuse.FATTR_FH
		in.Fh = h.fh
	}
	x.mu.Unlock()
	in.InHeader = x.hdr(id)
	var out fuse.AttrOut
	return errOf(x.raw.SetAttr(nil, in, &out))
}

// billy.Change

func (x *nfsFS) Chmod(p string, mode os.FileMode) error {
	in := &fuse.SetAttrIn{}
	in.Valid, in.Mode = fuse.FATTR_MODE, uint32(mode.Perm())|uint32(mode&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky)>>12)
	return x.setattr(p, in)
}

// Files belong to the user who mounted the drive; ownership changes are accepted and ignored.
func (x *nfsFS) Lchown(string, int, int) error { return nil }
func (x *nfsFS) Chown(string, int, int) error  { return nil }

func (x *nfsFS) Chtimes(p string, atime, mtime time.Time) error {
	in := &fuse.SetAttrIn{}
	in.Valid = fuse.FATTR_ATIME | fuse.FATTR_MTIME
	in.Atime, in.Atimensec = uint64(atime.Unix()), uint32(atime.Nanosecond())
	in.Mtime, in.Mtimensec = uint64(mtime.Unix()), uint32(mtime.Nanosecond())
	return x.setattr(p, in)
}

type nfsFile struct {
	x      *nfsFS
	name   string
	id, fh uint64
	kept   bool // the handle belongs to x.open and stays open after Close
	off    int64
}

func (f *nfsFile) Name() string { return f.name }

func (f *nfsFile) ReadAt(p []byte, off int64) (int, error) {
	res, st := f.x.raw.Read(nil, &fuse.ReadIn{InHeader: f.x.hdr(f.id), Fh: f.fh, Offset: uint64(off), Size: uint32(len(p))}, p)
	if !st.Ok() {
		return 0, errOf(st)
	}
	b, st := res.Bytes(p)
	n := copy(p, b)
	res.Done()
	f.x.f.cnt.misc("nfsReadBytes", int64(n))
	if f.x.trace != nil {
		f.x.trace(f.name, off, n)
	}
	if !st.Ok() {
		return n, errOf(st)
	}
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

func (f *nfsFile) Read(p []byte) (int, error) {
	n, err := f.ReadAt(p, f.off)
	f.off += int64(n)
	return n, err
}

func (f *nfsFile) Write(p []byte) (int, error) {
	n, st := f.x.raw.Write(nil, &fuse.WriteIn{InHeader: f.x.hdr(f.id), Fh: f.fh, Offset: uint64(f.off), Size: uint32(len(p))}, p)
	f.off += int64(n)
	return int(n), errOf(st)
}

func (f *nfsFile) Seek(off int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
		f.off = off
	case io.SeekCurrent:
		f.off += off
	default:
		return 0, billy.ErrNotSupported
	}
	return f.off, nil
}

func (f *nfsFile) Close() error {
	if !f.kept {
		f.x.raw.Release(nil, &fuse.ReleaseIn{InHeader: f.x.hdr(f.id), Fh: f.fh})
	}
	return nil
}

func (f *nfsFile) Lock() error   { return nil }
func (f *nfsFile) Unlock() error { return nil }

func (f *nfsFile) Truncate(size int64) error {
	in := &fuse.SetAttrIn{}
	in.Valid, in.Size = fuse.FATTR_SIZE, uint64(size)
	return f.x.setattr(f.name, in)
}

type nfsInfo struct {
	name string
	a    fuse.Attr
}

func (i *nfsInfo) Name() string { return i.name }
func (i *nfsInfo) Size() int64  { return int64(i.a.Size) }
func (i *nfsInfo) Mode() os.FileMode {
	m := os.FileMode(i.a.Mode & 0o777)
	switch i.a.Mode & syscall.S_IFMT {
	case syscall.S_IFDIR:
		m |= os.ModeDir
	case syscall.S_IFLNK:
		m |= os.ModeSymlink
	case syscall.S_IFIFO:
		m |= os.ModeNamedPipe
	case syscall.S_IFSOCK:
		m |= os.ModeSocket
	case syscall.S_IFCHR:
		m |= os.ModeDevice | os.ModeCharDevice
	case syscall.S_IFBLK:
		m |= os.ModeDevice
	}
	return m
}
func (i *nfsInfo) ModTime() time.Time { return time.Unix(int64(i.a.Mtime), int64(i.a.Mtimensec)) }
func (i *nfsInfo) IsDir() bool        { return i.a.Mode&syscall.S_IFMT == syscall.S_IFDIR }
func (i *nfsInfo) Sys() any {
	id := i.a.Ino
	if id == 0 {
		id = 1 // the root's attributes carry no inode number
	}
	return &nfsfile.FileInfo{Nlink: i.a.Nlink, UID: i.a.Uid, GID: i.a.Gid, Fileid: id}
}

// nfsHandler maps NFS file handles to paths. A short path is its own handle, so handles survive a
// restart of this program (the client keeps using them); a long one is a hash recorded in a file
// in the cache directory for the same reason.
type nfsHandler struct {
	fs     *nfsFS
	mu     sync.Mutex
	hashes map[string]string
	log    *os.File
}

func newNFSHandler(x *nfsFS, cacheDir string) *nfsHandler {
	h := &nfsHandler{fs: x, hashes: map[string]string{}}
	name := filepath.Join(cacheDir, "nfs-handles")
	if f, err := os.Open(name); err == nil {
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			if k, v, ok := strings.Cut(sc.Text(), "\t"); ok {
				h.hashes[k] = v
			}
		}
		f.Close()
	}
	h.log, _ = os.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	return h
}

func (h *nfsHandler) Mount(context.Context, net.Conn, nfs.MountRequest) (nfs.MountStatus, billy.Filesystem, []nfs.AuthFlavor) {
	return nfs.MountStatusOk, h.fs, []nfs.AuthFlavor{nfs.AuthFlavorUnix, nfs.AuthFlavorNull}
}

func (h *nfsHandler) Change(billy.Filesystem) billy.Change { return h.fs }

func (h *nfsHandler) FSStat(_ context.Context, _ billy.Filesystem, s *nfs.FSStat) error {
	var out fuse.StatfsOut
	hd := h.fs.hdr(1)
	h.fs.raw.StatFs(nil, &hd, &out)
	bs := uint64(out.Bsize)
	if bs == 0 {
		bs = 4096
	}
	s.TotalSize, s.FreeSize, s.AvailableSize = out.Blocks*bs, out.Bfree*bs, out.Bavail*bs
	s.TotalFiles, s.FreeFiles, s.AvailableFiles = out.Files, out.Ffree, out.Ffree
	return nil
}

func (h *nfsHandler) ToHandle(_ billy.Filesystem, parts []string) []byte {
	p := clean(strings.Join(parts, "/"))
	// Lengths are multiples of 4: the XDR decoder in go-nfs does not skip opaque padding.
	if len(p) <= 60 {
		b := append([]byte{'p'}, p...)
		return append(b, make([]byte, (4-len(b)%4)%4)...)
	}
	sum := sha256.Sum256([]byte(p))
	k := hex.EncodeToString(sum[:16])
	h.mu.Lock()
	if _, ok := h.hashes[k]; !ok {
		h.hashes[k] = p
		if h.log != nil {
			fmt.Fprintf(h.log, "%s\t%s\n", k, p)
		}
	}
	h.mu.Unlock()
	return append([]byte{'h', 0, 0, 0}, sum[:16]...)
}

func (h *nfsHandler) FromHandle(fh []byte) (billy.Filesystem, []string, error) {
	if len(fh) < 2 {
		return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
	}
	var p string
	switch fh[0] {
	case 'p':
		p = strings.TrimRight(string(fh[1:]), "\x00")
	case 'h':
		h.mu.Lock()
		p = h.hashes[hex.EncodeToString(fh[4:])]
		h.mu.Unlock()
	}
	if p == "" {
		return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
	}
	if p == "/" {
		return h.fs, []string{}, nil
	}
	return h.fs, strings.Split(p[1:], "/"), nil
}

func (h *nfsHandler) InvalidateHandle(billy.Filesystem, []byte) error { return nil }
func (h *nfsHandler) HandleLimit() int                                { return 1 << 30 }

// serveNFS serves the drive on 127.0.0.1 and mounts it at mnt with the system's NFS client. The
// port is kept in the cache directory: after a crash, a restarted server takes the same port and
// the still-mounted folder carries on where it stopped.
func serveNFS(f *FS, mnt, cacheDir, name string, ttl time.Duration) (unmount func() error, wait func(), err error) {
	portFile := filepath.Join(cacheDir, "nfs-port")
	var ln net.Listener
	if b, e := os.ReadFile(portFile); e == nil {
		ln, _ = net.Listen("tcp", "127.0.0.1:"+strings.TrimSpace(string(b)))
	}
	if ln == nil {
		if ln, err = net.Listen("tcp", "127.0.0.1:0"); err != nil {
			return nil, nil, err
		}
	}
	port := ln.Addr().(*net.TCPAddr).Port
	os.WriteFile(portFile, []byte(strconv.Itoa(port)+"\n"), 0o600)
	x := newNFSFS(f, ttl)
	switch os.Getenv("REMOTESSD_NFS_TRACE") {
	case "":
	case "reads":
		x.traceReads()
	default:
		nfs.Log.SetLevel(nfs.TraceLevel)
	}
	srv := &nfs.Server{Handler: newNFSHandler(x, cacheDir)}
	done := make(chan struct{})
	go func() { log.Printf("nfs server: %v", srv.Serve(ln)); close(done) }()

	if !nfsMounted(mnt) {
		os.MkdirAll(mnt, 0o755)
		ac := strconv.Itoa(max(1, int(ttl/time.Second)))
		// locallocks: locks work between programs on this computer only, as on Linux. noresvport: a
		// user can't bind the reserved ports the client would otherwise use. Small reads and little
		// client read-ahead: Finder previews read the start of every file shown, and each byte the
		// client reads ahead is downloaded; the server reads ahead itself once a read is sequential.
		opts := "vers=3,tcp,port=" + strconv.Itoa(port) + ",mountport=" + strconv.Itoa(port) +
			",noresvport,locallocks,hard,intr,rsize=262144,wsize=1048576,readahead=2,dsize=65536" +
			",acregmin=" + ac + ",acregmax=" + ac + ",acdirmin=" + ac + ",acdirmax=" + ac
		out, e := exec.Command("/sbin/mount_nfs", "-o", opts, "127.0.0.1:/", mnt).CombinedOutput()
		if e != nil {
			ln.Close()
			return nil, nil, fmt.Errorf("mount_nfs: %v: %s", e, strings.TrimSpace(string(out)))
		}
	}
	unmount = func() error {
		x.release("/")
		// Already unmounted (by the app or the user) is fine.
		if out, e := exec.Command("/sbin/umount", mnt).CombinedOutput(); e != nil && nfsMounted(mnt) {
			return fmt.Errorf("umount: %v: %s", e, strings.TrimSpace(string(out)))
		}
		ln.Close()
		return nil
	}
	return unmount, func() { <-done; x.release("/") }, nil
}

// traceReads logs, every 10 seconds, how many bytes clients read from each file and the furthest
// offset read, to see what Finder, Quick Look and other programs read.
func (x *nfsFS) traceReads() {
	type rs struct{ bytes, end int64 }
	var mu sync.Mutex
	m := map[string]*rs{}
	x.trace = func(p string, off int64, n int) {
		mu.Lock()
		r := m[p]
		if r == nil {
			r = &rs{}
			m[p] = r
		}
		r.bytes += int64(n)
		r.end = max(r.end, off+int64(n))
		mu.Unlock()
	}
	go func() {
		for range time.Tick(10 * time.Second) {
			mu.Lock()
			for p, r := range m {
				log.Printf("read %s: %d bytes, up to offset %d", p, r.bytes, r.end)
			}
			m = map[string]*rs{}
			mu.Unlock()
		}
	}()
}

// nfsMounted reports whether mnt is already an NFS mount (left by a server that crashed).
func nfsMounted(mnt string) bool {
	out, err := exec.Command("/sbin/mount", "-t", "nfs").Output()
	if err != nil {
		return false
	}
	abs, _ := filepath.Abs(mnt)
	// The mount table names the real path (/var is /private/var); resolve the parent, not the mount.
	if dir, err := filepath.EvalSymlinks(filepath.Dir(abs)); err == nil {
		abs = filepath.Join(dir, filepath.Base(abs))
	}
	for _, l := range strings.Split(string(out), "\n") {
		if strings.Contains(l, " on "+abs+" (") {
			return true
		}
	}
	return false
}
