package main

import (
	"bufio"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
)

// nfsRootID is the file id of the drive's root folder.
const nfsRootID = 1

// nfsIDs records where each file id handed out in an NFS handle was last seen: its folder's id and
// its name. A rename changes one entry, and everything under a moved folder follows it.
//
// The table is also appended to a file in the cache directory, so a server restarted under a
// still-mounted folder (after a crash) resolves the handles the client already holds.
type nfsIDs struct {
	mu  sync.Mutex
	loc map[uint64]nfsLoc
	log *os.File
}

type nfsLoc struct {
	dir  uint64
	name string
}

func newNFSIDs() *nfsIDs { return &nfsIDs{loc: map[uint64]nfsLoc{}} }

// note records that id is called name in the folder dir.
func (t *nfsIDs) note(id, dir uint64, name string) {
	if id == 0 || id == nfsRootID {
		return
	}
	l := nfsLoc{dir, name}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.loc[id] == l {
		return
	}
	t.loc[id] = l
	t.write(id, l)
}

// forget drops an id whose file is gone.
func (t *nfsIDs) forget(id uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.loc[id]; ok {
		delete(t.loc, id)
		t.write(id, nfsLoc{})
	}
}

// path returns the path id was last seen at.
func (t *nfsIDs) path(id uint64) (string, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	var names []string
	for id != nfsRootID {
		l, ok := t.loc[id]
		if !ok || len(names) > 4096 { // unknown, or a loop left by a lost update
			return "", false
		}
		names = append(names, l.name)
		id = l.dir
	}
	for i, j := 0, len(names)-1; i < j; i, j = i+1, j-1 {
		names[i], names[j] = names[j], names[i]
	}
	return "/" + strings.Join(names, "/"), true
}

// write appends one change to the file: "id dir name", with dir 0 for a forgotten id. Call with
// t.mu held.
func (t *nfsIDs) write(id uint64, l nfsLoc) {
	if t.log != nil {
		fmt.Fprintf(t.log, "%d %d %s\n", id, l.dir, strconv.Quote(l.name))
	}
}

// load reads the table a previous server of the same mount session left.
func (t *nfsIDs) load(file string) {
	f, err := os.Open(file)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	t.mu.Lock()
	defer t.mu.Unlock()
	for sc.Scan() {
		a, rest, _ := strings.Cut(sc.Text(), " ")
		b, q, _ := strings.Cut(rest, " ")
		id, e1 := strconv.ParseUint(a, 10, 64)
		dir, e2 := strconv.ParseUint(b, 10, 64)
		name, e3 := strconv.Unquote(q)
		if e1 != nil || e2 != nil || e3 != nil { // a line cut short by a crash
			continue
		}
		if dir == 0 {
			delete(t.loc, id)
		} else {
			t.loc[id] = nfsLoc{dir, name}
		}
	}
}

// open starts the file afresh with the current table (dropping replaced and forgotten entries)
// and appends to it from then on.
func (t *nfsIDs) open(file string) error {
	tmp := file + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(f)
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, l := range t.loc {
		fmt.Fprintf(w, "%d %d %s\n", id, l.dir, strconv.Quote(l.name))
	}
	if err := w.Flush(); err != nil {
		f.Close()
		return err
	}
	if err := os.Rename(tmp, file); err != nil {
		f.Close()
		return err
	}
	t.log = f
	return nil
}
