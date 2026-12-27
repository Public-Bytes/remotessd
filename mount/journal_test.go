package main

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func testJournal() *Journal {
	j := &Journal{f: &FS{}, pend: map[string]*jrec{}, busy: map[string]*jrec{}, gone: map[string]*jrec{}, chain: map[string][]*jrec{},
		recent: map[string]int64{}, kids: map[string]map[string]int{}, own: map[string][2]int64{},
		rate: map[uint32]*rateWin{}, landed: map[string]map[string]landed{}}
	j.cond = sync.NewCond(&j.mu)
	return j
}

func (j *Journal) add(r *jrec) *jrec {
	j.seq++
	r.Seq = j.seq
	r.done = make(chan struct{})
	j.insert(r)
	return r
}

func TestGitRepo(t *testing.T) {
	for p, want := range map[string]string{
		"/w/.git/index.lock":           "/w/.git",
		"/w/.git/refs/heads/main.lock": "/w/.git",
		"/w/.git/modules/m/HEAD.lock":  "/w/.git",
		"/srv/r.git/refs/heads/x.lock": "/srv/r.git",
		"/srv/r.git/HEAD.lock":         "/srv/r.git",
		"/srv/bare/refs/tags/v1.lock":  "/srv/bare",
		"/home/notes/todo.lock":        "",
		"/.git/HEAD.lock":              "/.git",
	} {
		if got := gitRepo(p); got != want {
			t.Errorf("gitRepo(%s) = %q, want %q", p, got, want)
		}
	}
}

// A lock barrier waits only for objects and refs of its own repository, not for a bulk backlog
// elsewhere, and config.lock waits for nothing else.
func TestBarrierScope(t *testing.T) {
	j := testJournal()
	var bulk []*jrec
	for i := 0; i < 100; i++ { // a clone in another repository
		bulk = append(bulk, j.add(&jrec{Op: "w", Path: "/big/.git/objects/pack/p" + string(rune('a'+i%26)) + string(rune('a'+i/26)), Size: 10, pid: 7}))
	}
	work := j.add(&jrec{Op: "w", Path: "/small/f.txt", Size: 10, pid: 8})
	obj := j.add(&jrec{Op: "w", Path: "/small/.git/objects/ab/cdef", Size: 10, pid: 9})
	ref := j.add(&jrec{Op: "mvd", From: "/small/.git/refs/heads/main.lock", Path: "/small/.git/refs/heads/main", Bar: true, pid: 9})
	cfg := j.add(&jrec{Op: "mvd", From: "/small/.git/config.lock", Path: "/small/.git/config", Bar: true, pid: 9})
	if len(ref.deps) != 1 || ref.deps[0] != obj {
		t.Fatalf("ref barrier deps = %d records, want just the object", len(ref.deps))
	}
	if len(cfg.deps) != 0 || !j.startable(cfg) {
		t.Fatalf("config.lock should not wait: deps %d", len(cfg.deps))
	}
	if j.startable(ref) {
		t.Fatal("ref barrier startable before its object")
	}
	if !ref.hot || !obj.hot || !work.hot {
		t.Fatal("barrier, its object and a lone save should be hot")
	}
	if bulk[len(bulk)-1].hot {
		t.Fatal("the end of a 100-record burst should be bulk")
	}
	// The object can't be replaced while the barrier waits for it.
	if j.coalescible(obj) {
		t.Fatal("a barrier dependency must not be coalesced")
	}
	j.finishLocked(obj, jDone)
	if !j.startable(ref) {
		t.Fatal("ref barrier not startable after its object")
	}
	// A non-git lock waits for its folder only.
	other := j.add(&jrec{Op: "w", Path: "/docs/a/x", Size: 1, pid: 9})
	lk := j.add(&jrec{Op: "mvd", From: "/docs/a/state.lock", Path: "/docs/a/state", Bar: true, pid: 9})
	if len(lk.deps) != 1 || lk.deps[0] != other {
		t.Fatalf("folder lock deps = %d", len(lk.deps))
	}
}

// A record queued after a barrier with a lower seq (journaled before it) still becomes a
// dependency, and a hot record's earlier records on the same path become hot too.
func TestLateDepAndPromotion(t *testing.T) {
	j := testJournal()
	j.seq = 10
	bar := j.add(&jrec{Op: "mvd", From: "/r/.git/index.lock", Path: "/r/.git/index", Bar: true})
	late := &jrec{Seq: 5, Op: "w", Path: "/r/.git/objects/00/11", Size: 1, done: make(chan struct{}), replay: true}
	j.insert(late)
	if len(bar.deps) != 1 || !late.hot || late.pin != 1 {
		t.Fatalf("late record: deps %d hot %v pin %d", len(bar.deps), late.hot, late.pin)
	}
	for i := 0; i < 40; i++ {
		j.add(&jrec{Op: "w", Path: "/bulk/f", Size: 1, pid: 3})
	}
	j.add(&jrec{Op: "w", Path: "/bulk/g", Size: 1, pid: 3})
	first := j.chain["/bulk/f"][0]
	first.state = jInflight // being sent: a delete can't replace it, so it must go first
	if j.chain["/bulk/g"][0].hot {
		t.Fatal("bulk record hot")
	}
	j.add(&jrec{Op: "rm", Path: "/bulk/f", pid: 4})
	if !first.hot {
		t.Fatal("a hot delete must promote the pending save of its path")
	}
}

// A listing fetched while an upload finished shows the uploaded version, not the drive's older one.
func TestOverlayLanded(t *testing.T) {
	j := testJournal()
	w := j.add(&jrec{Op: "w", Path: "/d/f", Size: 3})
	mv := j.add(&jrec{Op: "mvd", From: "/d/.t", Path: "/d/g"})
	rm := j.add(&jrec{Op: "rm", Path: "/d/h"})
	mark := j.mark()
	w.up = &Meta{ID: 1, Path: "/d/f", Version: 7}
	j.finishLocked(w, jDone)
	mv.up = &Meta{ID: 2, Path: "/d/g", Version: 3}
	j.finishLocked(mv, jDone)
	j.finishLocked(rm, jDone)
	old := map[string]*Meta{"f": {ID: 1, Version: 6}, "g": {ID: 9, Version: 1}, ".t": {ID: 2}, "h": {ID: 5}}
	j.overlay("/d", old, mark)
	if old["f"].Version != 7 || old["g"].ID != 2 || old[".t"] != nil || old["h"] != nil {
		t.Fatalf("overlay: f v%d g id %d .t %v h %v", old["f"].Version, old["g"].ID, old[".t"], old["h"])
	}
	fresh := map[string]*Meta{"f": {ID: 1, Version: 8}}
	j.overlay("/d", fresh, j.mark())
	if fresh["f"].Version != 8 {
		t.Fatal("a listing fetched after the upload must be kept as is")
	}
}

func TestMovingNotStartable(t *testing.T) {
	j := testJournal()
	r := j.add(&jrec{Op: "w", Path: "/a", Size: 1})
	r.moving = true
	if j.startable(r) {
		t.Fatal("a save being moved must not start")
	}
}

// failing sends a save of /d/f through result with err, as if the drive had answered that.
func failing(t *testing.T, j *Journal, err error) *jrec {
	t.Helper()
	r := j.add(&jrec{Op: "w", Path: "/d/f", Size: 3, mem: []byte("abc"), Mem: true})
	r.state = jInflight
	j.busy[r.Path] = r
	j.nInline++
	j.inBytes += r.Size
	j.result(r, nil, err, nil)
	return r
}

func journalWithLog(t *testing.T) *Journal {
	j := testJournal()
	j.cdir = t.TempDir()
	j.wq = make(chan *jw, 16)
	go func() {
		for w := range j.wq {
			if w.done != nil {
				w.done <- nil
			}
		}
	}()
	return j
}

// Answers that can pass leave the save in the journal and the file visible, pause the uploader, and
// show up as "held" in the status. A server error is retried but is not held.
func TestHeldAnswers(t *testing.T) {
	for _, c := range []struct {
		name string
		err  *apiErr
		held bool
		work bool // pauses file content only
	}{
		{"quota", &apiErr{status: 429, errno: "EQUOTA"}, true, false},
		{"rate", &apiErr{status: 429, errno: "ERATE", retry: 30 * time.Second}, true, false},
		{"key", &apiErr{status: 401, errno: "EACCES"}, true, false},
		{"full", &apiErr{status: 507, errno: "ENOSPC"}, true, true},
		{"busy", &apiErr{status: 503, errno: "EIO"}, false, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			j := journalWithLog(t)
			r := failing(t, j, c.err)
			if r.state != jQueued || j.pend[r.Path] != r || j.refused != 0 {
				t.Fatalf("state %d, pending %v, refused %d: the save must stay queued", r.state, j.pend[r.Path] == r, j.refused)
			}
			if es, _ := os.ReadDir(j.cdir); len(es) != 0 {
				t.Fatalf("content moved to the conflicts folder: %v", es)
			}
			until := j.pause
			if c.work {
				until = j.pauseW
				if j.pause.After(time.Now()) || j.startable(r) {
					t.Fatal("storage full must pause only file content")
				}
			}
			if !until.After(time.Now()) {
				t.Fatal("no pause")
			}
			if _, ok := j.status()["held"]; ok != c.held {
				t.Fatalf("status held = %v, want %v", ok, c.held)
			}
		})
	}
}

// The uploader waits for the Retry-After the drive sent, then starts the save again.
func TestHeldResumes(t *testing.T) {
	j := journalWithLog(t)
	r := failing(t, j, &apiErr{status: 507, errno: "ENOSPC", retry: 100 * time.Millisecond})
	if d := time.Until(j.pauseW); d < 50*time.Millisecond || d > 150*time.Millisecond {
		t.Fatalf("paused for %v, want about the 100ms the drive asked", d)
	}
	if j.startable(r) {
		t.Fatal("startable during the pause")
	}
	time.Sleep(120 * time.Millisecond)
	if !j.startable(r) {
		t.Fatal("not startable after Retry-After")
	}
	if _, ok := j.status()["retryAt"]; ok {
		t.Fatal("status still shows a pause")
	}
}

// Answers that can't change keep the content in the conflicts folder and drop the file from the mount.
func TestEvictedAnswers(t *testing.T) {
	for _, c := range []*apiErr{{status: 403, errno: "EACCES"}, {status: 403, errno: "EROFS"}, {status: 409, errno: "EISDIR"}} {
		t.Run(c.errno, func(t *testing.T) {
			j := journalWithLog(t)
			j.f.cnt, j.f.dirs, j.f.lastKnown, j.f.root = &Counters{Misc: map[string]int64{}}, map[string]*dirState{}, map[string]map[string]*Meta{}, &node{}
			r := failing(t, j, c)
			if r.state != jDone || j.refused != 1 {
				t.Fatalf("state %d, refused %d: the save must be closed and counted", r.state, j.refused)
			}
			if es, _ := os.ReadDir(j.cdir); len(es) != 2 {
				t.Fatalf("conflicts folder holds %d files, want the content and its note", len(es))
			}
			if j.pause.After(time.Now()) {
				t.Fatal("an answer that can't change must not pause the uploader")
			}
		})
	}
}

// A refused rename or delete is held too, and a refusal that can't change is not.
func TestHeldOps(t *testing.T) {
	j := journalWithLog(t)
	r := j.add(&jrec{Op: "rm", Path: "/d/g"})
	r.state = jInflight
	j.nOps++
	j.result(r, nil, &apiErr{status: 429, errno: "EQUOTA"}, nil)
	if r.state != jQueued || j.refused != 0 {
		t.Fatalf("delete state %d, refused %d: must stay queued", r.state, j.refused)
	}
}

// -retry-refused writes kept files back under the mount point and clears them.
func TestRetryRefused(t *testing.T) {
	cache, mnt := t.TempDir(), t.TempDir()
	cd := filepath.Join(cache, ".remotessd-conflicts")
	os.MkdirAll(cd, 0o700)
	os.WriteFile(filepath.Join(cd, "a"), []byte("hello"), 0o600)
	os.WriteFile(filepath.Join(cd, "a.json"), []byte(`{"path":"/docs/a.txt","reason":"drive: 429 EQUOTA"}`), 0o600)
	os.WriteFile(filepath.Join(cd, "b"), []byte("bad"), 0o600)
	os.WriteFile(filepath.Join(cd, "b.json"), []byte(`{"path":"/b","reason":"damaged in the local journal: x"}`), 0o600)
	if sent, failed := retryRefused(cache, mnt); sent != 1 || failed != 0 {
		t.Fatalf("sent %d, failed %d", sent, failed)
	}
	if b, _ := os.ReadFile(filepath.Join(mnt, "docs/a.txt")); string(b) != "hello" {
		t.Fatalf("content %q", b)
	}
	if _, err := os.Stat(filepath.Join(cd, "a.json")); err == nil {
		t.Fatal("note not removed")
	}
	if _, err := os.Stat(filepath.Join(cd, "b.json")); err != nil {
		t.Fatal("a damaged record must be left alone")
	}
}
