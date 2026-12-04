package main

// Write-back journal.
//
// Every change made through the mount is recorded in a journal in the cache directory and the call
// returns; a background uploader sends the journal to the drive. Saved files, new folders, renames,
// deletes, mode and time changes and symlinks are all journaled. close() of a written file returns
// once the file's record is written to the journal (it survives the mount process being killed); a
// syncer fsyncs the journal in groups a moment later. fsync() and fdatasync() return once the change
// and everything before it are fsynced in the journal: the guarantee a local disk gives. They do not
// wait for the upload.
//
// On disk (<cache>/journal):
//   log-<gen>   records, each: 4-byte length, 4-byte CRC-32 of the rest, 4-byte JSON length, JSON,
//               then, for a file of up to 64 KB, the file's bytes (kept in memory too until uploaded)
//   d/<seq>     the content of a bigger file as it was at close()
// Records: "w" a save (path, the drive version it started from, size, sha256, mode, mtime), "md" a
// folder, "mvd" a rename on the drive, "rm" a delete, "rd" a folder removal, "at" a mode or time
// change, "sl" a symlink; "mv" moves a save that is not on the drive yet to another name, "a" changes
// the mode or time of a queued save, "x" cancels a record and "done" marks one uploaded. A data file
// up to 64 MB is fsynced with the log by the syncer and checked against its sha256 on replay; a bigger
// one is fsynced before its record is written.
// On start the log is replayed in order. A torn or damaged record fails its CRC and is skipped (the
// reader looks for the next good record); a save whose content is missing or damaged is moved to
// the conflicts folder and reported. When the log passes 64 MB (or twice what the last rewrite
// kept) it is rewritten to hold only the records still pending.
//
// Ordering model:
//   - The local view changes at once: lookups and listings show pending records over the drive's
//     state (new names, and names deleted or renamed away hidden). A listing fetched while some of
//     this computer's changes reached the drive is corrected with them (mark/overlay), so a file
//     never shows an older version because its upload finished during the fetch.
//   - Per path: records that touch the same path reach the drive in the order they were made.
//     Records on different paths go in any order and in parallel. A save that has not started yet
//     is replaced by a newer save, delete or rename onto its path (only the latest version is
//     uploaded), unless a barrier waits for it.
//   - Parents before children: a rename, delete, attribute change or symlink waits for pending
//     folders above it. A commit creates missing parent folders on the drive, and a folder record
//     is mkdir -p, so a file never waits for its folder.
//   - Barriers wait only for the earlier records they depend on (barrierDep):
//       a lock file renamed into place in a git repository (index, HEAD, refs, packed-refs) waits
//       for the objects and refs written before it in the same repository, so another computer
//       never sees a ref or index ahead of the objects it names; config.lock, and a HEAD.lock
//       holding a symbolic ref (no barrier at all, see FS.symref), wait for nothing more than
//       their own path. Until the barrier is reached the drive still holds the lock file,
//       so other computers see the lock as held. A new lock of the same name on this computer
//       waits until the drive has the earlier rename.
//       Another *.lock renamed into place waits for earlier records in its folder and below.
//       A folder removal waits for earlier records at or under the folder.
//   - Priority: a record is hot when a person is probably waiting for it: a save of up to hotMax
//     or a folder, rename or delete made by a process that journaled at most burstN records in the
//     current and the previous second (a clone, unpack or install soon passes that and is bulk), a
//     lock file renamed into place, and every record someone waits for (fsync of a lock file,
//     sync, a rename or create that needs it). The records a hot record waits for under the rules
//     above become hot too, so priority never breaks the order. The uploader starts hot records
//     first, with slots bulk records can't fill, and the batcher sends them in requests of their
//     own ahead of the bulk queue. Bulk records go in the order they were made.
//   - What waits for the drive: creating, writing and closing a lock file (exclusive create of
//     *.lock is checked on the drive, so two computers can't both hold it; other exclusive creates
//     are checked at upload, -excl-async=false makes them wait), renames of folders, an fsync of the
//     mount's root folder (`sync <mountpoint>` waits for the whole journal), and
//     `remotessd-mount -sync`.
//   - Conflicts: every upload says which version it started from. If the drive's version moved on,
//     the last save wins (files are not merged) and the other version
//     stays in the drive's history; the conflict is counted and logged. An upload refused for any
//     other reason that can't change (folder scope, read-only key, a folder in the way) is not retried:
//     its content is kept in <cache>/.remotessd-conflicts with a note of why, and the status says so
//     (`remotessd-mount -retry-refused` sends those files again). A refused rename, delete or folder
//     change is logged and counted; the drive's state then shows.
//     Network errors and 5xx answers are retried, with a growing pause, for as long as it takes.
//     So are answers that can pass: a spent monthly limit or a rate limit (429), full storage (507,
//     which pauses only file content), and a key refused for the moment (401). The record stays in
//     the journal and the file stays visible; the uploader waits for Retry-After, else up to 10 min,
//     the status shows `held` and `retryAt`, and a restarted mount tries again at once.
//   - A save waits a moment before it is sent (20 ms, or 300 ms when the same path was saved in the
//     last 500 ms), so a file saved over and over uploads once while a file saved once reaches other
//     computers quickly.

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	jQueued = iota
	jInflight
	jDone
	jCancelled
)

type jrec struct {
	Seq    int64   `json:"seq"`
	Op     string  `json:"op"`
	Path   string  `json:"path,omitempty"`
	Ref    int64   `json:"ref,omitempty"`
	Base   int64   `json:"base,omitempty"` // drive version the content started from; 0 = new file
	Size   int64   `json:"size,omitempty"`
	Sha    string  `json:"sha,omitempty"`
	Mode   *uint32 `json:"mode,omitempty"`
	Mtime  int64   `json:"mtime,omitempty"`
	ID     int64   `json:"id,omitempty"`   // drive id of the file this content replaces
	Ino    uint64  `json:"ino,omitempty"`  // temporary inode number of a file created here
	At     int64   `json:"at,omitempty"`   // when it was journaled (ms)
	Mem    bool    `json:"mem,omitempty"`  // the bytes follow the JSON in the record
	From   string  `json:"from,omitempty"` // mvd: the path renamed to Path
	Bar    bool    `json:"bar,omitempty"`  // starts only after the earlier records it depends on (deps)
	Src    *Meta   `json:"src,omitempty"`  // mvd: the file being moved, as it was at the rename
	Atime  int64   `json:"atime,omitempty"`
	Ctime  int64   `json:"ctime,omitempty"`  // w: the ctime shown for the save, kept on the drive
	Target string  `json:"target,omitempty"` // sl: the symlink's target

	srcM   *Meta // mvd: the source, possibly itself still in the journal (for reads)
	linger int64 // ms to wait before sending, so a quick second save replaces this one

	mem []byte // the content of a small file, until uploaded (under Journal.mu once journaled)

	state  int
	urgent bool    // someone waits for it: no linger
	hot    bool    // sent ahead of bulk backlog (see "Priority" above)
	deps   []*jrec // barrier: earlier records it waits for
	pin    int     // barriers waiting for this record: a newer save must not replace it
	moving bool    // moveLocal is journaling a new path for it: not started meanwhile
	bi     *bItem  // its batch item while queued in the batcher
	pid    uint32  // process that made the change (0 = unknown)
	dep    func(*jrec) bool
	force  bool // send without the version check (after a conflict: last save wins)
	replay bool // left by the last run: it may have reached the drive before its "done" record
	done   chan struct{}
	meta   *Meta
	up     *Meta // the drive's answer once uploaded (under Journal.mu)
}

func (r *jrec) data(j *Journal) string { return filepath.Join(j.ddir, strconv.FormatInt(r.Seq, 10)) }

type jw struct {
	rec  *jrec
	sync bool
	done chan error
}

type Journal struct {
	f    *FS
	dir  string
	ddir string
	cdir string // conflicts folder

	mu        sync.Mutex
	cond      *sync.Cond
	seq       int64
	order     []*jrec // write records in seq order; head is the first not finished
	head      int
	pend      map[string]*jrec             // path -> latest live write
	busy      map[string]*jrec             // path -> record in flight
	gone      map[string]*jrec             // path -> pending delete or rename away (hidden locally)
	chain     map[string][]*jrec           // path -> unfinished records touching it, in the order made
	bars      []*jrec                      // unfinished barriers
	hotQ      []*jrec                      // hot records not finished, roughly in seq order
	rate      map[uint32]*rateWin          // writer pid -> records journaled recently (burst detection)
	finGen    int64                        // count of finished records, for listings fetched meanwhile
	landed    map[string]map[string]landed // folder -> name -> latest record finished there
	recent    map[string]int64             // path -> when it was last saved (ms), for the linger
	nOps      int                          // folder, rename, delete and attribute records in flight
	unsynced  atomic.Bool                  // records appended since the last fsync of the log
	syncMu    sync.Mutex                   // syncWait
	logMu     sync.Mutex                   // fsync of the log vs. replacing it
	syncWait  []chan error
	dataSync  []string // data files written since the last fsync
	syncKick  chan struct{}
	closeSync bool                      // a close waits for the fsync of its record
	kids      map[string]map[string]int // folder -> child name -> pending writes at or under it
	own       map[string][2]int64       // path -> [base we started from, version our last upload made]
	nInline   int
	nBig      int
	inBytes   int64
	bytes     int64 // pending bytes
	memB      int64 // bytes of small files held in memory
	count     int
	pause     time.Time // no request starts before this
	pauseW    time.Time // no upload of file content starts before this (storage full)
	heldWhy   string    // why the last hold began; shown in the status while a pause lasts
	fails     int

	uploaded, conflicts, refused int64
	lastErr                      string
	lastErrAt                    int64
	refusedList                  []string
	replayNote                   string

	merged int64 // saves the drive merged with a save made elsewhere

	wq      chan *jw
	transit atomic.Int64 // writes and moves that are in the log but not yet in memory: no compaction then
	log     *os.File
	logGen  int
	logSize int64
	logMax  int64 // compact when the log passes this: 64 MB, or twice what the last compaction kept
}

// A save waits lingerShort before it is sent, or lingerLong when the same path was saved within
// the last recentMs: an editor or build tool that saves one file over and over uploads it once, while
// a file saved once reaches other computers quickly.
const lateSyncMax = 64 << 20

const (
	lingerShort = 20
	lingerLong  = 300
	recentMs    = 500
)

func isLock(p string) bool { return strings.HasSuffix(p, ".lock") }

// Hot records go ahead of bulk backlog: see "Priority" at the top of this file.
const (
	hotMax = 4 << 20 // largest save that can be hot
	burstN = 32      // records per second that make a process a bulk writer
)

type rateWin struct{ start, cur, prev int64 }

// bursty counts a record of pid and reports whether pid journaled more than burstN records in the
// current or the previous second. Call with j.mu held.
func (j *Journal) bursty(pid uint32) bool {
	now := time.Now().UnixMilli()
	w := j.rate[pid]
	if w == nil {
		if len(j.rate) > 4096 {
			j.rate = map[uint32]*rateWin{}
		}
		w = &rateWin{start: now}
		j.rate[pid] = w
	}
	if d := now - w.start; d >= 1000 {
		w.prev = w.cur
		if d >= 2000 {
			w.prev = 0
		}
		w.cur, w.start = 0, now
	}
	w.cur++
	return w.cur > burstN || w.prev > burstN
}

// promote makes r hot, and with it every record r waits for: earlier records of its paths, a
// pending folder above it, and a barrier's dependencies. Call with j.mu held.
func (j *Journal) promote(r *jrec) {
	if r.hot || r.state >= jDone {
		return
	}
	r.hot = true
	j.hotQ = append(j.hotQ, r)
	if r.bi != nil {
		j.f.batch.bump(r.bi)
	}
	for _, p := range r.paths() {
		for _, x := range j.chain[p] {
			if x == r {
				break
			}
			j.promote(x)
		}
	}
	for _, x := range r.deps {
		j.promote(x)
	}
	if r.Op != "w" && r.Op != "md" {
		for c := parentOf(r.Path); c != "/"; c = parentOf(c) {
			if l := j.chain[c]; len(l) > 0 && l[0].Op == "md" {
				j.promote(l[0])
			}
		}
	}
	j.cond.Broadcast()
}

// gitRepo returns the repository folder of a path inside a git repository (the .git folder, or a
// bare repository), or "".
func gitRepo(p string) string {
	if i := strings.Index(p, "/.git/"); i >= 0 {
		return p[:i+5]
	}
	if i := strings.LastIndex(p, "/refs/"); i >= 0 {
		return p[:i]
	}
	if d := parentOf(p); strings.HasSuffix(d, ".git") {
		return d
	}
	return ""
}

// gitRefOrObject: p is an object, pack, ref or HEAD-like file of the repository at repo.
func gitRefOrObject(repo, p string) bool {
	if !under(p, repo) {
		return false
	}
	rest, b := p[len(repo):], baseOf(p)
	return strings.Contains(rest, "/objects/") || strings.Contains(rest, "/refs/") ||
		strings.HasSuffix(b, "HEAD") || b == "packed-refs" || b == "shallow"
}

// barrierDep returns which earlier records barrier r waits for, or nil for none:
//   - a folder removal: records at or under the folder;
//   - a lock file renamed into place in a git repository: the repository's objects and refs (not
//     for config, which names no objects);
//   - another lock file renamed into place: records in the lock's folder and below it.
func barrierDep(r *jrec) func(*jrec) bool {
	touches := func(x *jrec, ok func(string) bool) bool { return ok(x.Path) || (x.From != "" && ok(x.From)) }
	if r.Op == "rd" {
		return func(x *jrec) bool { return touches(x, func(p string) bool { return under(p, r.Path) }) }
	}
	if repo := gitRepo(r.From); repo != "" {
		if baseOf(r.Path) == "config" {
			return nil
		}
		return func(x *jrec) bool { return touches(x, func(p string) bool { return gitRefOrObject(repo, p) }) }
	}
	dir := parentOf(r.From)
	return func(x *jrec) bool { return touches(x, func(p string) bool { return under(p, dir) }) }
}

type landed struct {
	gen, at int64
	r       *jrec
}

// mark returns a position in the sequence of finished records. A folder listing fetched after it
// is passed to overlay with it, so changes that reached the drive meanwhile still show.
func (j *Journal) mark() int64 {
	if j == nil {
		return 0
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.finGen
}

// noteLanded remembers that r finished on the drive, for listings that were already being fetched.
// Call with j.mu held.
func (j *Journal) noteLanded(r *jrec) {
	j.finGen++
	now := time.Now().UnixMilli()
	for _, p := range r.paths() {
		d := j.landed[parentOf(p)]
		if d == nil {
			d = map[string]landed{}
			j.landed[parentOf(p)] = d
		}
		d[baseOf(p)] = landed{j.finGen, now, r}
	}
	if j.finGen%4096 == 0 {
		// Forget records that finished before any listing fetch still in progress began.
		for dir, d := range j.landed {
			for n, l := range d {
				if l.at < now-60000 {
					delete(d, n)
				}
			}
			if len(d) == 0 {
				delete(j.landed, dir)
			}
		}
	}
}

func openJournal(f *FS, cacheDir string) (*Journal, error) {
	j := &Journal{f: f, dir: filepath.Join(cacheDir, "journal"), cdir: filepath.Join(cacheDir, ".remotessd-conflicts"),
		pend: map[string]*jrec{}, busy: map[string]*jrec{}, gone: map[string]*jrec{}, chain: map[string][]*jrec{}, recent: map[string]int64{}, kids: map[string]map[string]int{}, own: map[string][2]int64{},
		rate: map[uint32]*rateWin{}, landed: map[string]map[string]landed{},
		wq: make(chan *jw, 4096), syncKick: make(chan struct{}, 1)}
	j.ddir = filepath.Join(j.dir, "d")
	j.cond = sync.NewCond(&j.mu)
	if err := os.MkdirAll(j.ddir, 0o700); err != nil {
		return nil, err
	}
	if err := j.replay(); err != nil {
		return nil, err
	}
	go j.writer()
	go j.run()
	go func() { // wakes the uploader after a pause, and waiters that check time
		for range time.Tick(10 * time.Millisecond) {
			j.cond.Broadcast()
		}
	}()
	return j, nil
}

// ---------- log ----------

func encodeRec(r *jrec) []byte {
	p, _ := json.Marshal(r)
	var data []byte
	if r.Mem {
		data = r.mem
	}
	n := 4 + len(p) + len(data)
	b := make([]byte, 8+n)
	binary.BigEndian.PutUint32(b[0:], uint32(n))
	binary.BigEndian.PutUint32(b[8:], uint32(len(p)))
	copy(b[12:], p)
	copy(b[12+len(p):], data)
	binary.BigEndian.PutUint32(b[4:], crc32.ChecksumIEEE(b[8:]))
	return b
}

// parseLog returns the records in b. A record that fails its length or CRC check is skipped: the
// reader moves on byte by byte until it finds the next record that checks out.
func parseLog(b []byte) (recs []*jrec, skipped int) {
	for off := 0; off < len(b); {
		if off+8 <= len(b) {
			n := int(binary.BigEndian.Uint32(b[off:]))
			if n >= 4 && n < 1<<21 && off+8+n <= len(b) && crc32.ChecksumIEEE(b[off+8:off+8+n]) == binary.BigEndian.Uint32(b[off+4:]) {
				jl := int(binary.BigEndian.Uint32(b[off+8:]))
				var r jrec
				if jl <= n-4 && json.Unmarshal(b[off+12:off+12+jl], &r) == nil {
					if r.Mem {
						r.mem = make([]byte, n-4-jl) // non-nil also when empty
						copy(r.mem, b[off+12+jl:off+8+n])
					}
					recs = append(recs, &r)
					off += 8 + n
					continue
				}
			}
		}
		skipped++
		off++
	}
	return
}

func (j *Journal) segments() []int {
	ents, _ := os.ReadDir(j.dir)
	var gens []int
	for _, e := range ents {
		if g, err := strconv.Atoi(strings.TrimPrefix(e.Name(), "log-")); err == nil && strings.HasPrefix(e.Name(), "log-") {
			gens = append(gens, g)
		}
	}
	sort.Ints(gens)
	return gens
}

func syncDir(d string) error {
	f, err := os.Open(d)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

// replay rebuilds the pending writes from the log left by the last run, then rewrites the log to
// hold just them.
func (j *Journal) replay() error {
	gens := j.segments()
	live := map[int64]*jrec{}
	byPath := map[string]*jrec{}
	skipped, nrec := 0, 0
	var lastBar int64
	for _, g := range gens {
		b, err := os.ReadFile(filepath.Join(j.dir, "log-"+strconv.Itoa(g)))
		if err != nil {
			return err
		}
		recs, sk := parseLog(b)
		skipped += sk
		nrec += len(recs)
		for _, r := range recs {
			j.seq = max(j.seq, r.Seq, r.Ref)
			switch r.Op {
			case "w":
				if old := byPath[r.Path]; old != nil && old.Seq != r.Seq && old.Seq > lastBar {
					delete(live, old.Seq)
				}
				live[r.Seq] = r
				byPath[r.Path] = r
			case "md", "at", "sl", "rd":
				live[r.Seq] = r
			case "rm", "mvd":
				// Mirrors setPend: a queued save of the path is replaced by the delete or rename over it.
				if old := byPath[r.Path]; old != nil && old.Seq > lastBar {
					delete(live, old.Seq)
				}
				live[r.Seq] = r
				delete(byPath, r.From)
				delete(byPath, r.Path)
				if r.Bar {
					lastBar = r.Seq
				}
			case "a":
				if w := live[r.Ref]; w != nil {
					if r.Mode != nil {
						w.Mode = r.Mode
					}
					if r.Mtime != 0 {
						w.Mtime = r.Mtime
					}
					if r.Atime != 0 {
						w.Atime = r.Atime
					}
					if r.Ctime != 0 {
						w.Ctime = r.Ctime
					}
				}
			case "mv":
				w := live[r.Ref]
				if w == nil {
					continue
				}
				if byPath[w.Path] == w {
					delete(byPath, w.Path)
				}
				if old := byPath[r.Path]; old != nil && old != w {
					delete(live, old.Seq)
				}
				w.Path, w.Base = r.Path, r.Base
				byPath[r.Path] = w
			case "x", "done":
				if w := live[r.Ref]; w != nil {
					delete(live, r.Ref)
					if byPath[w.Path] == w {
						delete(byPath, w.Path)
					}
				}
			}
		}
	}
	var recs []*jrec
	for _, r := range live {
		recs = append(recs, r)
	}
	sort.Slice(recs, func(a, b int) bool { return recs[a].Seq < recs[b].Seq })
	keep := map[string]bool{}
	bad := 0
	bySeq := map[int64]*jrec{}
	for _, r := range recs {
		if r.Op != "w" {
			r.state = jQueued
			r.done = make(chan struct{})
			r.replay = true
			if r.Op == "mvd" {
				r.srcM = r.Src
				if w := bySeq[r.Ref]; w != nil && w.meta != nil {
					r.srcM = w.meta
				}
			}
			r.meta = j.metaOf(r)
			j.insert(r)
			continue
		}
		bySeq[r.Seq] = r
		if err := checkData(r.data(j), r); err != nil {
			if r.Mem {
				r.Mem = false // keepRefused writes the bytes it has
			}
			bad++
			j.keepRefused(r, "damaged in the local journal: "+err.Error())
			continue
		}
		keep[strconv.FormatInt(r.Seq, 10)] = true
		r.state = jQueued
		r.done = make(chan struct{})
		r.replay = true // its inode number stays: the drive keeps it (newIno)
		r.meta = j.metaOf(r)
		j.insert(r)
	}
	// Data files with no record are from closes that never returned.
	ents, _ := os.ReadDir(j.ddir)
	orphans := 0
	for _, e := range ents {
		if !keep[e.Name()] {
			os.Remove(filepath.Join(j.ddir, e.Name()))
			orphans++
		}
	}
	if len(gens) > 0 {
		j.replayNote = fmt.Sprintf("replayed %d records from %d log files: %d writes pending, %d bytes of damaged or torn records skipped, %d unfinished data files removed, %d damaged writes kept in %s",
			nrec, len(gens), len(j.order), skipped, orphans, bad, j.cdir)
		log.Printf("journal: %s", j.replayNote)
	}
	j.logGen = 0
	if len(gens) > 0 {
		j.logGen = gens[len(gens)-1]
	}
	return j.compact()
}

func checkData(p string, r *jrec) error {
	if r.Mem {
		if int64(len(r.mem)) != r.Size {
			return errors.New("size mismatch")
		}
		if h := sha256.Sum256(r.mem); hex.EncodeToString(h[:]) != r.Sha {
			return errors.New("checksum mismatch")
		}
		return nil
	}
	st, err := os.Stat(p)
	if err != nil {
		return err
	}
	if st.Size() != r.Size {
		return fmt.Errorf("size %d, record says %d", st.Size(), r.Size)
	}
	if r.Sha != "" {
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if h := sha256.Sum256(b); hex.EncodeToString(h[:]) != r.Sha {
			return errors.New("checksum mismatch")
		}
	}
	return nil
}

// compact writes a new log holding the pending writes and removes the older logs. Called by replay
// before the writer starts, and by the writer itself.
func (j *Journal) compact() error {
	j.mu.Lock()
	var buf bytes.Buffer
	for _, r := range j.order[j.head:] {
		if r.state == jQueued || r.state == jInflight {
			buf.Write(encodeRec(r))
		}
	}
	j.mu.Unlock()
	gen := j.logGen + 1
	p := filepath.Join(j.dir, "log-"+strconv.Itoa(gen))
	nf, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	if _, err := nf.Write(buf.Bytes()); err != nil {
		nf.Close()
		return err
	}
	if err := nf.Sync(); err != nil {
		nf.Close()
		return err
	}
	syncDir(j.dir)
	if j.log != nil {
		j.log.Close()
	}
	for _, g := range j.segments() {
		if g < gen {
			os.Remove(filepath.Join(j.dir, "log-"+strconv.Itoa(g)))
		}
	}
	// A long backlog (a clone of tens of thousands of files) keeps most records live: compacting
	// again at the next 64 MB rewrote all of them over and over, holding up every close meanwhile.
	j.log, j.logGen, j.logSize, j.logMax = nf, gen, int64(buf.Len()), 2*int64(buf.Len())

	return nil
}

// writer appends records in groups: every record waiting at the moment goes out in one write. A
// close waits for that write only, so its save survives the mount process dying; the syncer makes
// it durable (fsync) a moment later, in the background. Waiters that need durability (fsync, lock
// files, -close-fsync) are handed to the syncer, which covers every record written before it starts.
func (j *Journal) writer() {
	go j.syncer()
	for w := range j.wq {
		group := []*jw{w}
	more:
		for len(group) < 4096 {
			select {
			case x := <-j.wq:
				group = append(group, x)
			default:
				break more
			}
		}
		var buf bytes.Buffer
		for _, x := range group {
			if x.rec != nil {
				buf.Write(encodeRec(x.rec))
				j.f.cnt.misc("journal_"+x.rec.Op, 1)
			}
		}
		var err error
		if buf.Len() > 0 {
			t0 := time.Now()
			_, err = j.log.Write(buf.Bytes())
			j.f.cnt.misc("us_logWrite", time.Since(t0).Microseconds())
			j.f.cnt.misc("logWrites", 1)
			j.unsynced.Store(true)
			if err != nil {
				log.Printf("journal: writing the log failed: %v", err)
			}
		}
		j.logSize += int64(buf.Len())
		var syncers []chan error
		for _, x := range group {
			if x.done == nil {
				continue
			}
			if x.sync && err == nil {
				syncers = append(syncers, x.done)
			} else {
				x.done <- err
			}
		}
		j.syncMu.Lock()
		j.syncWait = append(j.syncWait, syncers...)
		j.syncMu.Unlock()
		select {
		case j.syncKick <- struct{}{}:
		default:
		}
		if j.logSize > max(j.logMax, 64<<20) && j.transit.Load() == 0 {
			j.logMu.Lock() // the syncer must not fsync a log being replaced
			if err := j.compact(); err != nil {
				log.Printf("journal: compacting the log failed: %v", err)
			}
			j.logMu.Unlock()
		}
	}
}

// syncer fsyncs the log (and the data folder) whenever records were written since the last fsync.
// Records written while one fsync runs share the next one (group commit).
func (j *Journal) syncer() {
	for range j.syncKick {
		j.syncMu.Lock()
		if !j.unsynced.Load() && len(j.syncWait) == 0 {
			j.syncMu.Unlock()
			continue
		}
		waiters, files := j.syncWait, j.dataSync
		j.syncWait, j.dataSync = nil, nil
		j.unsynced.Store(false)
		j.syncMu.Unlock()
		j.f.cnt.misc("journal_fsync", 1)
		for _, p := range files {
			if df, err := os.Open(p); err == nil { // gone = uploaded or cancelled meanwhile
				df.Sync()
				df.Close()
			}
		}
		j.logMu.Lock()
		err := syncDir(j.ddir)
		if err == nil {
			err = j.log.Sync()
		}
		j.logMu.Unlock()
		if err != nil {
			log.Printf("journal: fsync of the log failed: %v", err)
		}
		for _, w := range waiters {
			w <- err
		}
	}
}

// flush makes every record appended so far durable (fsync of a file or folder).
func (j *Journal) flush() error {
	if j == nil {
		return nil
	}
	return j.append(nil, true)
}

// append queues a record. With durable it returns once the record is fsynced; otherwise once it is
// written to the log (wait) or at once.
func (j *Journal) append(r *jrec, durable bool) error {
	return j.appendW(r, durable, false)
}

func (j *Journal) appendW(r *jrec, durable, wait bool) error {
	w := &jw{rec: r, sync: durable}
	if durable || wait {
		w.done = make(chan error, 1)
	}
	t0 := time.Now()
	j.wq <- w
	if w.done != nil {
		err := <-w.done
		j.f.cnt.misc("us_appendWait", time.Since(t0).Microseconds())
		return err
	}
	return nil
}

// ---------- pending state ----------

func (j *Journal) metaOf(r *jrec) *Meta {
	switch r.Op {
	case "md":
		m := &Meta{Path: r.Path, Kind: "d", Mode: 0o755, Mtime: r.At, Ctime: r.At, Version: 1, pr: r}
		if r.Mode != nil {
			m.Mode = *r.Mode
		}
		if r.Ino == 0 {
			r.Ino = newIno()
		}
		m.tmpIno = r.Ino
		// A folder shown only because of pending entries under it keeps this number too: an NFS
		// client takes a changed file id for a different folder.
		dirInos.Store(r.Path, r.Ino)
		return m
	case "mvd":
		var m Meta
		if r.srcM != nil {
			m = *r.srcM
		} else if r.Src != nil {
			m = *r.Src
		}
		m.Path, m.pr, m.Data = r.Path, r, nil
		m.Ctime = r.At
		if m.ID == 0 && m.tmpIno == 0 {
			m.tmpIno = newIno()
		}
		return &m
	case "sl":
		if r.Ino == 0 {
			r.Ino = newIno()
		}
		return &Meta{Path: r.Path, Kind: "l", Mode: 0o777, Size: int64(len(r.Target)), Data: []byte(r.Target), Mtime: r.At, Ctime: r.At, Version: 1, tmpIno: r.Ino, pr: r, Own: true}
	case "rm", "at", "rd":
		return nil
	}
	m := &Meta{ID: r.ID, Path: r.Path, Kind: "f", Mode: 0o644, Size: r.Size, Mtime: r.Mtime, Ctime: r.Ctime, pr: r}
	if m.Ctime == 0 {
		m.Ctime = r.At
	}
	if r.Mode != nil {
		m.Mode = *r.Mode
	}
	if r.ID == 0 {
		m.tmpIno = r.Ino
		if m.tmpIno == 0 {
			m.tmpIno = newIno()
			r.Ino = m.tmpIno
		}
	}
	return m
}

// paths are the paths a record changes on the drive. Records sharing a path are sent in the order
// they were made.
func (r *jrec) paths() []string {
	if r.Op == "mvd" {
		return []string{r.Path, r.From}
	}
	return []string{r.Path}
}

// addKids counts a pending entry in every folder above it, so folders that exist only because of
// pending changes show up in listings. Call with j.mu held.
func (j *Journal) addKids(p string, d int) {
	for c := p; c != "/"; c = parentOf(c) {
		par := parentOf(c)
		k := j.kids[par]
		if k == nil {
			k = map[string]int{}
			j.kids[par] = k
		}
		k[baseOf(c)] += d
		if k[baseOf(c)] <= 0 {
			delete(k, baseOf(c))
			if len(k) == 0 {
				delete(j.kids, par)
			}
		}
	}
}

// coalescible: a queued save that a newer change of its path may replace. A save a barrier waits
// for is kept, so the barrier still covers it.
func (j *Journal) coalescible(r *jrec) bool {
	return r != nil && r.Op == "w" && r.state == jQueued && r.pin == 0
}

// setPend applies a new record to the local view. Call with j.mu held.
func (j *Journal) setPend(r *jrec) {
	show := func(p string) {
		if old := j.pend[p]; old != nil && old != r {
			j.dropPend(old)
			if j.coalescible(old) && (r.Op == "w" || r.Op == "rm" || (r.Op == "mvd" && p == r.Path)) {
				j.finishLocked(old, jCancelled)
			}
		}
	}
	switch r.Op {
	case "w", "md", "sl":
		show(r.Path)
		delete(j.gone, r.Path)
		j.pend[r.Path] = r
		j.addKids(r.Path, 1)
	case "mvd":
		show(r.Path)
		show(r.From)
		delete(j.gone, r.Path)
		j.gone[r.From] = r
		j.pend[r.Path] = r
		j.addKids(r.Path, 1)
	case "rm", "rd":
		show(r.Path)
		j.gone[r.Path] = r
	}
}

// readMem copies pending in-memory content; ok is false when there is none (any more).
func (j *Journal) readMem(r *jrec, dest []byte, off int64) (int, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if r.mem == nil {
		return 0, false
	}
	if off >= int64(len(r.mem)) {
		return 0, true
	}
	return copy(dest, r.mem[off:]), true
}

func (j *Journal) dropPend(r *jrec) {
	if j.pend[r.Path] == r {
		delete(j.pend, r.Path)
		j.addKids(r.Path, -1)
	}
}

// insert adds a record. Call with j.mu held.
func (j *Journal) insert(r *jrec) {
	i := len(j.order)
	for i > j.head && j.order[i-1].Seq > r.Seq {
		i--
	}
	j.order = append(j.order, nil)
	copy(j.order[i+1:], j.order[i:])
	j.order[i] = r
	for _, p := range r.paths() {
		j.chain[p] = append(j.chain[p], r)
	}
	if r.Op == "w" {
		j.memB += int64(len(r.mem))
		j.bytes += r.Size
		now := time.Now().UnixMilli()
		r.linger = lingerShort
		if t, ok := j.recent[r.Path]; ok && now-t < recentMs {
			r.linger = lingerLong
		}
		if len(j.recent) > 100000 {
			j.recent = map[string]int64{}
		}
		j.recent[r.Path] = now
	}
	if r.Bar {
		if r.dep = barrierDep(r); r.dep != nil {
			for _, x := range j.order[j.head:] {
				if x.Seq < r.Seq && x.state < jDone && r.dep(x) {
					r.deps = append(r.deps, x)
					x.pin++
				}
			}
		}
	}
	// A record journaled before a barrier that is already queued (records are queued once written
	// to the log, not always in seq order).
	for _, b := range j.bars {
		if b.Seq > r.Seq && b.dep != nil && b.dep(r) {
			b.deps = append(b.deps, r)
			r.pin++
			if b.hot {
				j.promote(r)
			}
		}
	}
	if r.Bar {
		j.bars = append(j.bars, r)
	}
	j.count++
	j.setPend(r)
	if (r.Bar && r.Op == "mvd") || (!r.replay && (r.Op != "w" || r.Size <= hotMax) && !j.bursty(r.pid)) {
		j.promote(r)
	}
	j.cond.Broadcast()
}

// startable: no earlier unfinished record shares a path with r, a barrier's dependencies are
// finished, and a rename, delete or attribute change waits for pending folders above its path.
// Call with j.mu held.
func (j *Journal) startable(r *jrec) bool {
	if r.Op == "w" && j.pauseW.After(time.Now()) {
		return false
	}
	for _, p := range r.paths() {
		if l := j.chain[p]; len(l) == 0 || l[0] != r {
			return false
		}
	}
	if r.moving {
		return false
	}
	if len(r.deps) > 0 {
		k := 0
		for _, x := range r.deps {
			if x.state < jDone {
				r.deps[k] = x
				k++
			}
		}
		clear(r.deps[k:])
		if r.deps = r.deps[:k]; k > 0 {
			return false
		}
	}
	if r.Op == "mvd" || r.Op == "rm" || r.Op == "at" || r.Op == "sl" {
		for c := parentOf(r.Path); c != "/"; c = parentOf(c) {
			if l := j.chain[c]; len(l) > 0 && l[0].Op == "md" {
				return false
			}
		}
	}
	return true
}

// finishLocked ends a record (done or cancelled). Call with j.mu held.
func (j *Journal) finishLocked(r *jrec, st int) {
	if r.state == jDone || r.state == jCancelled {
		return
	}
	r.state = st
	j.dropPend(r)
	if st == jDone {
		j.noteLanded(r)
	}
	if r.Bar {
		for _, x := range r.deps {
			x.pin--
		}
		r.deps = nil
		for i, b := range j.bars {
			if b == r {
				j.bars = append(j.bars[:i:i], j.bars[i+1:]...)
				break
			}
		}
	}
	r.bi = nil
	for _, p := range r.paths() {
		if j.gone[p] == r {
			delete(j.gone, p)
		}
		l := j.chain[p]
		for i, x := range l {
			if x == r {
				l = append(l[:i:i], l[i+1:]...)
				break
			}
		}
		if len(l) == 0 {
			delete(j.chain, p)
		} else {
			j.chain[p] = l
		}
	}
	if j.busy[r.Path] == r {
		delete(j.busy, r.Path)
	}
	j.count--
	if r.Op == "w" {
		j.bytes -= r.Size
	}
	close(r.done)
	for j.head < len(j.order) && (j.order[j.head].state == jDone || j.order[j.head].state == jCancelled) {
		j.order[j.head] = nil
		j.head++
	}
	if j.head > 4096 && j.head > len(j.order)/2 {
		j.order = append([]*jrec(nil), j.order[j.head:]...)
		j.head = 0
	}
	j.memB -= int64(len(r.mem))
	if st == jCancelled && r.Op == "w" {
		// A program may have opened this version before a newer save replaced it: it keeps reading
		// it, from memory (the record holds it until no open file refers to it) or from the data file
		// for a while.
		if !r.Mem {
			p := r.data(j)
			time.AfterFunc(2*time.Minute, func() { os.Remove(p) })
		}
	} else {
		r.mem = nil
	}
	j.cond.Broadcast()
}

// overlay puts pending changes into a folder listing: new files and folders, and folders that exist
// only because of them, and hides names deleted or renamed away here.
// since is a mark() taken before the listing was fetched: changes of this computer that reached the
// drive after it may be missing from the listing, so they are applied too.
func (j *Journal) overlay(dir string, ents map[string]*Meta, since int64) {
	if j == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	for name, l := range j.landed[dir] {
		p := join(dir, name)
		if l.gen <= since || j.pend[p] != nil || j.gone[p] != nil {
			continue
		}
		switch r := l.r; {
		case r.Op == "rm" || r.Op == "rd" || (r.Op == "mvd" && p == r.From):
			delete(ents, name)
		case r.up != nil:
			c := *r.up
			c.Data = nil
			if r.Op == "sl" {
				c.Data = []byte(r.Target)
			}
			ents[name] = &c
		}
	}
	for p := range j.gone {
		if parentOf(p) == dir && j.pend[p] == nil {
			delete(ents, baseOf(p))
		}
	}
	for name := range j.kids[dir] {
		p := join(dir, name)
		if r := j.pend[p]; r != nil {
			ents[name] = r.meta
		} else if ents[name] == nil {
			ents[name] = &Meta{Path: p, Kind: "d", Mode: 0o755, Mtime: time.Now().UnixMilli(), Version: 1, tmpIno: j.dirIno(p)}
		}
	}
}

var dirInos sync.Map

func (j *Journal) dirIno(p string) uint64 {
	if v, ok := dirInos.Load(p); ok {
		return v.(uint64)
	}
	v, _ := dirInos.LoadOrStore(p, newIno())
	return v.(uint64)
}

// pending answers a lookup from the journal: a pending file or folder, a folder that has some under
// it, or (ENOENT) a name deleted or renamed away here. ok is false when the journal has no say.
func (j *Journal) pending(p string) (*Meta, syscall.Errno, bool) {
	if j == nil {
		return nil, 0, false
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if r := j.pend[p]; r != nil {
		return r.meta, 0, true
	}
	if len(j.kids[p]) > 0 {
		return &Meta{Path: p, Kind: "d", Mode: 0o755, Mtime: time.Now().UnixMilli(), Version: 1, tmpIno: j.dirIno(p)}, 0, true
	}
	if j.gone[p] != nil {
		return nil, syscall.ENOENT, true
	}
	return nil, 0, false
}

// hasUnder reports pending entries in dir.
func (j *Journal) hasUnder(dir string) bool {
	if j == nil {
		return false
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	return len(j.kids[dir]) > 0
}

// localDir reports a folder that is on this computer and maybe not on the drive yet.
func (j *Journal) localDir(dir string) bool {
	if j == nil {
		return false
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	r := j.pend[dir]
	return len(j.kids[dir]) > 0 || (r != nil && r.Op == "md")
}

// ---------- journaling a close ----------

// write journals the content of a node's local copy. Call with n.mu held.
func (j *Journal) write(n *node, p string) syscall.Errno {
	st, err := n.stage.Stat()
	if err != nil {
		return syscall.EIO
	}
	size := st.Size()
	j.mu.Lock()
	j.seq++
	r := &jrec{Seq: j.seq, Op: "w", Path: p, Size: size, At: time.Now().UnixMilli(), done: make(chan struct{}), pid: n.wpid}
	prev := j.pend[p]
	j.mu.Unlock()
	// The drive version this content started from.
	if prev != nil && prev.Op == "mvd" {
		// A save over a file renamed here: it replaces what the rename puts there.
		r.Base, r.ID = prev.Base, prev.meta.ID
		if r.ID == 0 {
			r.Ino = prev.meta.tmpIno
		}
		r.force = prev.Base == 0
	} else if prev != nil {
		r.Base, r.ID, r.Ino = prev.Base, prev.ID, prev.Ino
	} else {
		var m *Meta
		if n.meta != nil && n.meta.pr == nil {
			m = n.meta
		}
		if lm, e := n.f.lookup(p); e == 0 && lm.pr == nil {
			m = lm
		}
		if m != nil && m.ID != 0 {
			r.Base, r.ID = m.Version, m.ID
			if n.base != 0 {
				r.Base = n.base // the version it had when opened: a save in between elsewhere is a conflict
			}
			if !n.created {
				md := m.Mode
				r.Mode = &md
			}
		}
	}
	if r.ID == 0 {
		r.Ino = n.StableAttr().Ino
	}
	if n.pendMode != nil {
		md := *n.pendMode
		r.Mode = &md
	}
	r.Mtime = st.ModTime().UnixMilli()
	// The ctime localMeta showed while the file was open: it stays the same once uploaded, or git
	// would take every file it just wrote for changed.
	r.Ctime = max(r.Mtime, n.pendCtime)
	if n.pendMtime != nil {
		r.Mtime = *n.pendMtime
	}
	j.mu.Lock()
	r.Mem = size <= inlineMax && j.memB < 256<<20
	j.mu.Unlock()
	if r.Mem {
		// A small file goes into the record itself: one fsync of the log.
		r.mem = make([]byte, size)
		if _, err := n.stage.ReadAt(r.mem, 0); err != nil && err != io.EOF {
			return syscall.EIO
		}
		h := sha256.Sum256(r.mem)
		r.Sha = hex.EncodeToString(h[:])
		j.transit.Add(1)
		defer j.transit.Add(-1)
		if err := j.appendW(r, j.closeSync, true); err != nil {
			log.Printf("journal %s: %v", p, err)
			return syscall.EIO
		}
		return j.added(n, r)
	}
	// Copy the content, then write the record. Up to lateSyncMax the copy is checksummed and fsynced
	// by the syncer with the record (a copy torn by a power cut fails the checksum on replay and is
	// kept aside); a bigger one is fsynced here first.
	lateSync := size <= lateSyncMax
	df, err := os.OpenFile(r.data(j), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		log.Printf("journal %s: %v", p, err)
		return syscall.EIO
	}
	if size <= inlineMax {
		b := make([]byte, size)
		if _, err := n.stage.ReadAt(b, 0); err != nil && err != io.EOF {
			df.Close()
			return syscall.EIO
		}
		h := sha256.Sum256(b)
		r.Sha = hex.EncodeToString(h[:])
		_, err = df.Write(b)
	} else if lateSync {
		h := sha256.New()
		_, err = io.Copy(io.MultiWriter(df, h), io.NewSectionReader(n.stage, 0, size))
		r.Sha = hex.EncodeToString(h.Sum(nil))
	} else {
		err = n.stage.CopyTo(df)
	}
	if err == nil && !lateSync {
		err = df.Sync()
	}
	df.Close()
	if err == nil && lateSync {
		j.syncMu.Lock()
		j.dataSync = append(j.dataSync, r.data(j))
		j.syncMu.Unlock()
	}
	j.transit.Add(1)
	defer j.transit.Add(-1)
	if err == nil {
		err = j.appendW(r, j.closeSync, true)
	}
	if err != nil {
		os.Remove(r.data(j))
		log.Printf("journal %s: %v", p, err)
		return syscall.EIO
	}
	return j.added(n, r)
}

func (j *Journal) added(n *node, r *jrec) syscall.Errno {
	r.meta = j.metaOf(r)
	j.mu.Lock()
	j.insert(r)
	j.mu.Unlock()
	n.f.setEntry(r.meta.Path, r.meta)
	n.meta = r.meta
	return 0
}

// ---------- renames and deletes ----------

// moveLocal re-paths a pending write that is not on the drive (a file created here and not uploaded
// yet) to a new name. It reports false when the source is not such a write.
// dstBase is the drive version of the file the rename replaces (0 = none): the upload then replaces
// that version, which is not a conflict.
func (j *Journal) moveLocal(from, to string, dstBase int64) (bool, error) {
	if j == nil {
		return false, nil
	}
	j.mu.Lock()
	r := j.pend[from]
	if r == nil || r.Op != "w" || r.state != jQueued || r.ID != 0 || r.Base != 0 || len(j.chain[from]) != 1 {
		j.mu.Unlock()
		return false, nil
	}
	if old := j.pend[to]; old != nil && old.Op == "w" {
		dstBase = old.Base
	}
	j.seq++
	mv := &jrec{Seq: j.seq, Op: "mv", Ref: r.Seq, Path: to, Base: dstBase}
	// Once the mv record is in the log, a replay sends this save to the new name, so it must not
	// start to the old one meanwhile.
	r.moving = true
	j.mu.Unlock()
	j.transit.Add(1)
	defer j.transit.Add(-1)
	err := j.appendW(mv, j.closeSync, true)
	j.mu.Lock()
	defer j.mu.Unlock()
	r.moving = false
	j.cond.Broadcast()
	if err != nil {
		return true, err
	}
	if r.state != jQueued { // replaced or deleted meanwhile
		return false, nil
	}
	if len(j.chain[from]) != 1 {
		return false, nil
	}
	j.dropPend(r)
	delete(j.chain, from)
	r.Path = to
	r.Base = dstBase
	m := *r.meta
	m.Path = to
	r.meta = &m
	j.chain[to] = append(j.chain[to], r)
	j.setPend(r)
	j.cond.Broadcast()
	return true, nil
}

// cancel drops the pending write of p, waiting for it if it is already being sent. It reports
// whether the dropped write was a file only in the journal (never on the drive).
func (j *Journal) cancel(p string) (localOnly bool) {
	if j == nil {
		return false
	}
	j.mu.Lock()
	for {
		r := j.pend[p]
		if r == nil {
			for j.busy[p] != nil {
				j.cond.Wait()
			}
			j.mu.Unlock()
			return false
		}
		if r.state == jInflight {
			r.urgent = true
			j.promote(r)
			ch := r.done
			j.mu.Unlock()
			<-ch
			j.mu.Lock()
			continue
		}
		for j.busy[p] != nil { // an older upload of p
			j.cond.Wait()
		}
		if j.pend[p] != r || r.state != jQueued {
			continue
		}
		localOnly = r.ID == 0 && r.Base == 0
		j.finishLocked(r, jCancelled)
		j.seq++
		x := &jrec{Seq: j.seq, Op: "x", Ref: r.Seq}
		j.mu.Unlock()
		j.append(x, true)
		return localOnly
	}
}

// unlink records a delete of p. A file that exists only in the journal is dropped and its delete never
// reaches the drive; otherwise a delete record follows the pending changes of p.
func (j *Journal) unlink(p string, pid uint32) error {
	j.mu.Lock()
	if r := j.pend[p]; r != nil && r.Op == "w" && r.state == jQueued && r.ID == 0 && r.Base == 0 && len(j.chain[p]) == 1 {
		j.finishLocked(r, jCancelled)
		j.seq++
		x := &jrec{Seq: j.seq, Op: "x", Ref: r.Seq}
		j.mu.Unlock()
		return j.appendW(x, !r.Mem, true) // its data file is removed: the cancel must not be lost
	}
	j.seq++
	rm := &jrec{Seq: j.seq, Op: "rm", Path: p, At: time.Now().UnixMilli(), done: make(chan struct{}), pid: pid}
	j.insert(rm)
	j.mu.Unlock()
	return j.appendW(rm, false, true)
}

// rename records a rename of a file (or symlink) on the drive: the local view changes now, and the
// drive's rename follows the pending changes of both paths. With bar, it also waits for every
// change made before it (a lock file renamed into place: another computer must not see a ref or
// index before the files it names, and sees the lock held until then).
func (j *Journal) rename(from, to string, src *Meta, bar bool, pid uint32) (*Meta, error) {
	j.mu.Lock()
	j.seq++
	r := &jrec{Seq: j.seq, Op: "mvd", Path: to, From: from, Bar: bar, At: time.Now().UnixMilli(), done: make(chan struct{}), pid: pid}
	c := *src
	c.Data = nil
	r.srcM = &c
	if src.pr != nil && src.pr.Op == "w" {
		r.Ref = src.pr.Seq
		s := *src.pr.meta
		s.pr = nil
		r.Src = &s
	} else if src.pr == nil {
		s := c
		r.Src = &s
		r.Base, r.ID = src.Version, src.ID
	} else if src.pr.Op == "mvd" {
		r.srcM = src.pr.srcM
		if src.pr.Src != nil {
			s := *src.pr.Src
			r.Src = &s
		}
		r.Base, r.ID = src.pr.Base, src.pr.ID
	}
	r.meta = j.metaOf(r)
	if r.meta.ID == 0 {
		r.meta.tmpIno = src.tmpIno // the kernel keeps the same inode
		if r.meta.tmpIno == 0 {
			r.meta.tmpIno = newIno()
		}
	}
	j.insert(r)
	m := r.meta
	j.mu.Unlock()
	return m, j.appendW(r, false, true)
}

// mkdir records a new folder.
func (j *Journal) mkdir(p string, mode uint32, pid uint32) *Meta {
	j.mu.Lock()
	j.seq++
	r := &jrec{Seq: j.seq, Op: "md", Path: p, Mode: &mode, At: time.Now().UnixMilli(), done: make(chan struct{}), pid: pid}
	r.meta = j.metaOf(r)
	j.insert(r)
	j.mu.Unlock()
	j.appendW(r, false, true)
	return r.meta
}

// symlink records a new symlink.
func (j *Journal) symlink(p, target string) *Meta {
	j.mu.Lock()
	j.seq++
	r := &jrec{Seq: j.seq, Op: "sl", Path: p, Target: target, At: time.Now().UnixMilli(), done: make(chan struct{})}
	r.meta = j.metaOf(r)
	j.insert(r)
	j.mu.Unlock()
	j.appendW(r, false, true)
	return r.meta
}

// rmdir records a removal of an empty folder. It waits on the drive for every change made before
// it, so the folder is empty there too.
func (j *Journal) rmdir(p string) {
	j.mu.Lock()
	j.seq++
	r := &jrec{Seq: j.seq, Op: "rd", Path: p, Bar: true, At: time.Now().UnixMilli(), done: make(chan struct{})}
	j.insert(r)
	j.mu.Unlock()
	j.appendW(r, false, true)
}

// rmdirLocal drops a folder made here that is not on the drive yet and has nothing pending in it.
func (j *Journal) rmdirLocal(p string) bool {
	j.mu.Lock()
	r := j.pend[p]
	if r == nil || r.Op != "md" || r.state != jQueued || len(j.chain[p]) != 1 || len(j.kids[p]) > 0 {
		j.mu.Unlock()
		return false
	}
	j.finishLocked(r, jCancelled)
	j.seq++
	x := &jrec{Seq: j.seq, Op: "x", Ref: r.Seq}
	j.mu.Unlock()
	j.appendW(x, false, true)
	return true
}

// attr records a mode or time change. A queued save of p takes the change with it; otherwise an
// attribute record follows the pending changes of p. It returns the file as now seen here, or nil
// when the journal has nothing for p and the caller's copy should be changed.
func (j *Journal) attr(p string, cur *Meta, mode *uint32, mtime, atime int64) *Meta {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.seq++
	if r := j.pend[p]; r != nil && (r.Op == "w" || r.Op == "md") && r.state == jQueued {
		a := &jrec{Seq: j.seq, Op: "a", Ref: r.Seq, Mode: mode, Mtime: mtime, Atime: atime, Ctime: time.Now().UnixMilli()}
		r.Ctime = a.Ctime
		if mode != nil {
			r.Mode = mode
		}
		if mtime != 0 {
			r.Mtime = mtime
		}
		if atime != 0 {
			r.Atime = atime
		}
		m := *r.meta
		if mode != nil {
			m.Mode = *mode
		}
		if mtime != 0 {
			m.Mtime = mtime
		}
		if atime != 0 {
			m.Atime = atime
		}
		m.Ctime = a.Ctime
		r.meta = &m
		go j.append(a, false)
		return &m
	}
	r := &jrec{Seq: j.seq, Op: "at", Path: p, Mode: mode, Mtime: mtime, Atime: atime, At: time.Now().UnixMilli(), done: make(chan struct{})}
	j.insert(r)
	go j.append(r, false)
	m := *cur
	if mode != nil {
		m.Mode = *mode
	}
	if mtime != 0 {
		m.Mtime = mtime
	}
	if atime != 0 {
		m.Atime = atime
	}
	m.Ctime = r.At // sent with the record, so the drive keeps the ctime shown here
	if pr := j.pend[p]; pr != nil {
		c := *pr.meta
		c.Mode, c.Mtime, c.Atime, c.Ctime = m.Mode, m.Mtime, m.Atime, m.Ctime
		pr.meta = &c
		return &c
	}
	return &m
}

// ---------- waiting for the drive ----------

// waitPath waits until p has no pending upload, sending it ahead of the queue.
func (j *Journal) waitPath(p string) {
	if j == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	for {
		l := j.chain[p]
		if len(l) == 0 {
			return
		}
		for _, x := range l {
			x.urgent = true
			j.promote(x)
		}
		r := l[len(l)-1]
		j.cond.Broadcast()
		ch := r.done
		j.mu.Unlock()
		<-ch
		j.mu.Lock()
	}
}

// waitUnder waits for every pending upload at or under dir ("/" = all).
func (j *Journal) waitUnder(dir string) {
	if j == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	for {
		var w *jrec
		for _, r := range j.order[j.head:] {
			if (r.state == jQueued || r.state == jInflight) && (dir == "/" || under(r.Path, dir) || (r.From != "" && under(r.From, dir))) {
				r.urgent = true
				j.promote(r)
				w = r // wait for the latest; most earlier ones are done by then
			}
		}
		if w == nil {
			return
		}
		j.cond.Broadcast()
		ch := w.done
		j.mu.Unlock()
		<-ch
		j.mu.Lock()
	}
}

func under(p, dir string) bool { return p == dir || strings.HasPrefix(p, dir+"/") }

// waitDeps waits for the records a lock file renamed from `from` to `to` depends on (see
// barrierDep), for a rename that goes to the drive at once instead of through the journal.
func (j *Journal) waitDeps(from, to string) {
	if j == nil {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	dep := barrierDep(&jrec{Op: "mvd", From: from, Path: to})
	if dep == nil {
		return
	}
	var wait []*jrec
	for _, r := range j.order[j.head:] {
		if r.state < jDone && dep(r) {
			r.urgent = true
			j.promote(r)
			wait = append(wait, r)
		}
	}
	j.cond.Broadcast()
	for _, r := range wait {
		ch := r.done
		j.mu.Unlock()
		<-ch
		j.mu.Lock()
	}
}

// drain waits up to d for the whole journal to be uploaded and reports what is left.
func (j *Journal) drain(d time.Duration) (int, int64) {
	end := time.Now().Add(d)
	j.mu.Lock()
	defer j.mu.Unlock()
	for (j.count > 0 || len(j.busy) > 0) && time.Now().Before(end) {
		j.cond.Wait()
	}
	return j.count, j.bytes
}

// ---------- uploader ----------

func (j *Journal) run() {
	j.mu.Lock()
	for {
		started := false
		now := time.Now().UnixMilli()
		if time.Now().After(j.pause) {
			// Hot records first, with slots that bulk records can't fill.
			k := 0
			for _, r := range j.hotQ {
				if r.state >= jDone {
					continue
				}
				j.hotQ[k] = r
				k++
				full := (j.nInline >= 2400 || j.inBytes >= 40<<20) && j.nBig >= 6 && j.nOps >= 24
				if !full && r.state == jQueued && j.startable(r) && j.admit(r, now, true) {
					started = true
				}
			}
			clear(j.hotQ[k:])
			j.hotQ = j.hotQ[:k]
			// Then in order; urgent records (someone waits for them) skip the linger. The scan
			// stops as soon as nothing more can start, so it stays short while uploads are the
			// bottleneck.
			// Once the small-save slots are full, only a bounded stretch of the queue is looked at
			// for other records: a clone leaves tens of thousands queued, and scanning all of them
			// every few milliseconds kept the lock from the closes that add to the queue.
			budget := scanAfterFull
			for _, r := range j.order[j.head:] {
				smallFull := j.nInline >= 2000 || j.inBytes >= 32<<20
				if smallFull && j.nBig >= 4 && j.nOps >= 16 {
					break
				}
				if r.state != jQueued {
					continue
				}
				if smallFull {
					if budget--; budget < 0 {
						break
					}
					if r.Op == "w" && r.Size <= inlineMax {
						continue // admit would refuse it
					}
				}
				if j.startable(r) && j.admit(r, now, false) {
					started = true
				}
			}
		}
		// At most one scan every few milliseconds: closes and uploads wake the uploader many
		// thousand times a second, and each scan holds the journal lock that closes need.
		j.mu.Unlock()
		time.Sleep(3 * time.Millisecond)
		j.mu.Lock()
		if !started {
			j.cond.Wait()
		}
	}
}

// scanAfterFull is how many queued records the uploader looks at past the point where the small-save
// slots are full.
const scanAfterFull = 4096

// admit starts r if a slot is free: up to 16 renames, deletes and attribute changes, 2000 small
// saves (32 MB) and 4 big ones at a time, and for hot records a further 8, 400 (8 MB) and 2.
// Call with j.mu held.
func (j *Journal) admit(r *jrec, now int64, hot bool) bool {
	ops, nIn, inB, big := 16, 2000, int64(32<<20), 4
	if hot {
		ops, nIn, inB, big = 24, 2400, 40<<20, 6
	}
	switch {
	case r.Op == "md":
	case r.Op != "w":
		if j.nOps >= ops {
			return false
		}
		j.nOps++
	case !r.urgent && now-r.At < r.linger && j.count < 2000:
		// A moment's wait lets a file saved twice in a row (or created empty and then written)
		// upload once, and lets more files share a batch.
		return false
	case r.Size <= inlineMax:
		if j.nInline >= nIn || j.inBytes+r.Size > inB {
			return false
		}
		j.nInline++
		j.inBytes += r.Size
	default:
		if j.nBig >= big {
			return false
		}
		j.nBig++
	}
	r.state = jInflight
	j.busy[r.Path] = r
	go j.send(r)
	return true
}

// sendOp sends a folder, rename, delete or attribute record.
func (j *Journal) sendOp(r *jrec) {
	var m *Meta
	var err error
	switch r.Op {
	case "md":
		hdr := map[string]any{"op": "mkdir", "path": r.Path}
		if r.Ino >= tmpInoStart {
			hdr["ino"] = r.Ino
		}
		if r.Mode != nil {
			hdr["mode"] = *r.Mode
		}
		j.addItem(r, &bItem{hdr: hdr, after: func(m *Meta, err error) { go j.result(r, m, err, nil) }})
		return
	case "mvd":
		m, err = j.f.api.meta("POST", "mv", url.Values{"path": {r.From}, "to": {r.Path}, "ctime": {strconv.FormatInt(r.At, 10)}}, nil)
	case "rm":
		_, err = j.f.api.meta("POST", "rm", url.Values{"path": {r.Path}}, nil)
	case "rd":
		_, err = j.f.api.meta("POST", "rmdir", url.Values{"path": {r.Path}}, nil)
	case "sl":
		q := url.Values{"path": {r.Path}, "target": {r.Target}, "mtime": {strconv.FormatInt(r.At, 10)}, "ctime": {strconv.FormatInt(r.At, 10)}}
		if r.Ino >= tmpInoStart {
			q.Set("ino", strconv.FormatUint(r.Ino, 10))
		}
		m, err = j.f.api.meta("POST", "symlink", q, nil)
	case "at":
		q := url.Values{"path": {r.Path}, "ctime": {strconv.FormatInt(r.At, 10)}}
		if r.Mode != nil {
			q.Set("mode", strconv.Itoa(int(*r.Mode)))
		}
		if r.Mtime != 0 {
			q.Set("mtime", strconv.FormatInt(r.Mtime, 10))
		}
		if r.Atime != 0 {
			q.Set("atime", strconv.FormatInt(r.Atime, 10))
		}
		m, err = j.f.api.meta("POST", "attr", q, nil)
	}
	j.result(r, m, err, nil)
}

// opResult ends a folder, rename, delete or attribute record. Call with j.mu held; it unlocks.
func (j *Journal) opResult(r *jrec, m *Meta, err error) {
	var ae *apiErr
	isApi := errors.As(err, &ae)
	if r.Op != "md" {
		j.nOps--
	}
	if err != nil && j.retry(err, r.Op+" of "+r.Path) {
		r.state = jQueued
		delete(j.busy, r.Path)
		j.cond.Broadcast()
		j.mu.Unlock()
		return
	}
	if err != nil && !(isApi && ae.status == 404 && (r.Op == "rm" || r.Op == "rd" || r.Op == "at" || (r.Op == "mvd" && r.replay))) {
		// Nothing to keep: the drive's state stands, and the next listing shows it.
		j.refused++
		j.noteErr(fmt.Sprintf("the drive refused %s of %s (%v)", map[string]string{"md": "mkdir", "mvd": "rename", "rm": "delete", "at": "attribute change", "sl": "symlink", "rd": "rmdir"}[r.Op], r.Path, err))
	} else {
		j.fails = 0
	}
	if err == nil {
		// The version chain of a path (own) holds only while the path keeps our last upload.
		switch r.Op {
		case "mvd":
			if o, ok := j.own[r.From]; ok {
				j.own[r.Path] = o
			} else {
				delete(j.own, r.Path)
			}
			delete(j.own, r.From)
		case "rm", "rd":
			delete(j.own, r.Path)
		}
	}
	if err == nil {
		r.up = m
	}
	latest := j.pend[r.Path] == r
	j.finishLocked(r, jDone)
	j.seq++
	done := &jrec{Seq: j.seq, Op: "done", Ref: r.Seq}
	ino := r.meta
	j.mu.Unlock()
	j.append(done, false)
	if err != nil {
		j.f.mu.Lock()
		j.f.gen++
		j.f.dropDir(parentOf(r.Path), false)
		if r.From != "" {
			j.f.dropDir(parentOf(r.From), false)
		}
		j.f.mu.Unlock()
		go j.f.notify(r.Path)
		return
	}
	if m != nil && m.ID != 0 && ino != nil && ino.ID == 0 && ino.tmpIno != 0 {
		j.f.alias.Store(m.ID, ino.tmpIno)
	}
	if latest && m != nil && m.ID != 0 && (r.Op == "md" || r.Op == "mvd" || r.Op == "sl") {
		if r.Op != "sl" {
			m.Data = nil
		} else {
			m.Data = []byte(r.Target)
		}
		p := r.Path
		j.f.local(parentOf(p), func(e map[string]*Meta) {
			if x := e[baseOf(p)]; x != nil && x.pr == r {
				e[baseOf(p)] = m
			}
		})
	}
}

// addItem queues r's batch item, ahead of bulk items when r is hot or urgent.
func (j *Journal) addItem(r *jrec, it *bItem) {
	j.mu.Lock()
	it.pri = r.hot || r.urgent
	r.bi = it
	j.mu.Unlock()
	j.f.batch.add(it)
}

func (j *Journal) send(r *jrec) {
	if r.Op != "w" {
		j.sendOp(r)
		return
	}
	j.mu.Lock()
	p := r.Path
	hdr := map[string]any{"op": "commit", "path": p, "mtime": r.Mtime}
	if r.Ctime != 0 {
		hdr["ctime"] = r.Ctime
	}
	if r.ID == 0 && r.Ino >= tmpInoStart {
		hdr["ino"] = r.Ino
	}
	if r.Atime != 0 {
		hdr["atime"] = r.Atime
	}
	if r.Mode != nil {
		hdr["mode"] = *r.Mode
	}
	if !r.force {
		v := r.Base
		if o, ok := j.own[p]; ok && o[0] == r.Base {
			v = o[1]
		}
		hdr["ifVersion"] = v
		if !r.replay {
			// A stale base is merged on the drive (or the last save wins), not refused. Not after a
			// restart: the base may be stale only because this computer's own earlier save landed
			// before the crash, and merging the two would make a version nobody saved.
			hdr["merge"] = true
		}
	}
	if r.ID == 0 {
		// A file created here (often renamed over an existing one, as editors save): if the path
		// exists on the drive, the drive gives this content a new id, so other computers see a new
		// file (a new inode), not the old one changing under readers that have it open.
		hdr["replace"] = true
	}
	j.mu.Unlock()
	if r.Size <= inlineMax {
		j.mu.Lock()
		b := r.mem
		j.mu.Unlock()
		var err error
		if !r.Mem {
			b, err = os.ReadFile(r.data(j))
		}
		if err != nil {
			j.result(r, nil, fmt.Errorf("journal data: %w", err), nil)
			return
		}
		hdr["f"] = map[string]any{"len": len(b)}
		j.addItem(r, &bItem{hdr: hdr, data: b, after: func(m *Meta, err error) { go j.result(r, m, err, b) }})
		return
	}
	df, err := os.Open(r.data(j))
	if err != nil {
		j.result(r, nil, fmt.Errorf("journal data: %w", err), nil)
		return
	}
	j.mu.Lock()
	waited := r.urgent || r.hot
	j.mu.Unlock()
	m, err := j.f.uploadChunked(p, hdr, df, r.Size, waited)
	df.Close()
	j.result(r, m, err, nil)
}

func (j *Journal) result(r *jrec, m *Meta, err error, inline []byte) {
	var ae *apiErr
	isApi := errors.As(err, &ae)
	j.mu.Lock()
	r.bi = nil
	if r.Op != "w" {
		j.opResult(r, m, err)
		return
	}
	if r.Size <= inlineMax {
		j.nInline--
		j.inBytes -= r.Size
	} else {
		j.nBig--
	}
	if err != nil && strings.HasPrefix(err.Error(), "journal data:") {
		// The local copy is gone (should not happen): nothing to send, so report it and move on.
		j.refused++
		j.noteErr(fmt.Sprintf("could not upload %s: %v", r.Path, err))
		j.finishLocked(r, jDone)
		j.mu.Unlock()
		return
	}
	if err == nil {
		j.fails = 0
		j.uploaded++
		j.own[r.Path] = [2]int64{r.Base, m.Version}
		if m.Merged {
			// The drive merged this save with one made elsewhere: the file now differs from what was
			// sent. A later save from here started from this one, so it names this save's version.
			j.merged++
			j.own[r.Path] = [2]int64{r.Base, m.Saved}
			inline = nil
			log.Printf("journal: %s was changed elsewhere too; the drive merged both saves (version %d)", r.Path, m.Version)
		} else if m.Overwrote != 0 {
			j.conflicts++
			j.noteErr(fmt.Sprintf("conflict on %s: changed on the drive since this computer's copy (version %d); this save replaced it, the other version is in the drive's history", r.Path, r.Base))
		}
		if len(j.own) > 100000 {
			j.own = map[string][2]int64{}
		}
		r.up = m
		latest := j.pend[r.Path] == r
		j.finishLocked(r, jDone)
		j.seq++
		done := &jrec{Seq: j.seq, Op: "done", Ref: r.Seq}
		j.mu.Unlock()
		j.append(done, false)
		if inline != nil {
			j.f.cache.put("i_"+m.Hash, inline)
		}
		if r.Ino >= tmpInoStart {
			j.f.alias.Store(m.ID, r.Ino) // the inode number the kernel has for it stays
		}
		if latest {
			m.Data = nil
			j.f.setEntry(r.Path, m)
			if m.Merged {
				go j.f.notify(r.Path) // drop the kernel's copy of what was sent
			}
		}
		if !r.Mem {
			os.Remove(r.data(j))
		}
		return
	}
	if isApi && ae.status == 409 && (ae.errno == "ECONFLICT" || ae.errno == "EEXIST") && r.Sha != "" && !r.force {
		// After a crash the upload may have reached the drive before its "done" record was written.
		j.mu.Unlock()
		cur, e := j.f.api.meta("GET", "stat", url.Values{"path": {r.Path}}, nil)
		j.mu.Lock()
		if e == nil && cur.Hash == r.Sha {
			j.nInline++ // undo the count below: result is called again
			j.inBytes += r.Size
			j.mu.Unlock()
			j.result(r, cur, nil, inline)
			return
		}
	}
	if isApi && ae.status == 409 && (ae.errno == "ECONFLICT" || ae.errno == "EEXIST") {
		// Someone else saved this file since our copy started from it: the last save wins, and their
		// version stays in the drive's history.
		if r.replay {
			// Most likely our own upload from before the restart; send it again either way.
			log.Printf("journal: %s changed on the drive since version %d (probably this save, sent before the restart); sending it again", r.Path, r.Base)
			r.force = true
			r.state = jQueued
			delete(j.busy, r.Path)
			j.cond.Broadcast()
			j.mu.Unlock()
			return
		}
		j.conflicts++
		j.noteErr(fmt.Sprintf("conflict on %s: changed on the drive since this computer's copy (version %d); this save replaced it, the other version is in the drive's history", r.Path, r.Base))
		r.force = true
		r.state = jQueued
		delete(j.busy, r.Path)
		j.cond.Broadcast()
		j.mu.Unlock()
		return
	}
	if j.retry(err, "upload of "+r.Path) {
		r.state = jQueued
		delete(j.busy, r.Path)
		j.cond.Broadcast()
		j.mu.Unlock()
		return
	}
	// Refused for good by the drive (folder scope, read-only key, a folder in the way): keep the content here.
	latest := j.pend[r.Path] == r
	j.refused++
	j.mu.Unlock()
	where := j.keepRefused(r, err.Error())
	j.mu.Lock()
	j.noteErr(fmt.Sprintf("the drive refused %s (%v); the content is kept in %s", r.Path, err, where))
	j.finishLocked(r, jDone)
	j.seq++
	x := &jrec{Seq: j.seq, Op: "x", Ref: r.Seq}
	j.mu.Unlock()
	j.append(x, true)
	if latest {
		j.f.delEntry(r.Path)
		j.f.mu.Lock()
		j.f.gen++
		j.f.dropDir(parentOf(r.Path), false)
		j.f.mu.Unlock()
		go j.f.notify(r.Path)
	}
}

// holds reports an answer that says "not now" and can pass: a spent quota or rate limit (429), full
// storage (507, ENOSPC) or a key the drive refuses for the moment (401).
func (e *apiErr) holds() bool {
	return e.status == 429 || e.status == 401 || e.status == 507 || e.errno == "ENOSPC"
}

// retry decides what a failed request does. A network error, a 5xx answer or a holds() answer keeps
// the record queued, and retry pauses the uploader (only file content when the storage is full, so
// deletes can free space) for what the drive asked, else for a growing pause: up to 30 s, and up to
// 10 min for a held answer. It returns true then. Any other answer (EACCES, EROFS, EISDIR ...) can't
// change, so it returns false. Call with j.mu held.
func (j *Journal) retry(err error, what string) bool {
	var ae *apiErr
	isApi := errors.As(err, &ae)
	held := isApi && ae.holds()
	if isApi && ae.status < 500 && !held {
		return false
	}
	j.fails++
	d := time.Duration(min(1<<min(j.fails, 5), 30)) * time.Second
	if held {
		d = time.Duration(min(30<<min(j.fails, 5), 600)) * time.Second
	}
	if isApi && ae.retry > 0 {
		d = min(ae.retry, time.Hour)
	}
	until := &j.pause
	j.heldWhy = ""
	if held {
		full := ae.status == 507 || ae.errno == "ENOSPC"
		switch {
		case full:
			j.heldWhy, until = "the drive's storage is full", &j.pauseW
		case ae.errno == "EQUOTA":
			j.heldWhy = "the drive's monthly limit is used up"
		case ae.status == 401:
			j.heldWhy = "the drive does not accept this key right now"
		default:
			j.heldWhy = "the drive is limiting requests from this computer"
		}
	}
	if t := time.Now().Add(d); t.After(*until) {
		*until = t
	}
	if held {
		j.noteErr(fmt.Sprintf("%s failed (%v); held: %s. The file stays here and is sent when the drive allows it", what, err, j.heldWhy))
	} else {
		j.noteErr(fmt.Sprintf("%s failed (%v); retrying", what, err))
	}
	return true
}

// noteErr records the last error. Call with j.mu held.
func (j *Journal) noteErr(s string) {
	log.Printf("journal: %s", s)
	j.lastErr, j.lastErrAt = s, time.Now().UnixMilli()
}

// keepRefused moves a write the drive refused (or that was damaged) to the conflicts folder, with a
// note beside it, and returns where it went.
func (j *Journal) keepRefused(r *jrec, why string) string {
	os.MkdirAll(j.cdir, 0o700)
	name := time.Now().UTC().Format("20060102T150405") + "-" + strconv.FormatInt(r.Seq, 10) + "-" + strings.ReplaceAll(strings.TrimPrefix(r.Path, "/"), "/", "%")
	dst := filepath.Join(j.cdir, name)
	j.mu.Lock()
	mem := r.mem
	j.mu.Unlock()
	if mem != nil {
		os.WriteFile(dst, mem, 0o600)
	} else if os.Rename(r.data(j), dst) != nil {
		if b, err := os.ReadFile(r.data(j)); err == nil {
			os.WriteFile(dst, b, 0o600)
		}
	}
	note, _ := json.MarshalIndent(map[string]any{"path": r.Path, "reason": why, "size": r.Size, "savedAt": time.UnixMilli(r.At).UTC().Format(time.RFC3339)}, "", "  ")
	os.WriteFile(dst+".json", note, 0o600)
	j.mu.Lock()
	if len(j.refusedList) < 100 {
		j.refusedList = append(j.refusedList, dst)
	}
	j.mu.Unlock()
	return dst
}

// retryRefused saves the files kept in <cache>/.remotessd-conflicts again, by writing each one back
// to its path under the mount point, so the running mount journals and uploads it like any save. A
// file that was written is removed from the folder with its note. Files damaged in the journal are
// left alone. It returns how many were sent and how many could not be.
func retryRefused(cacheDir, mnt string) (sent, failed int) {
	notes, _ := filepath.Glob(filepath.Join(cacheDir, ".remotessd-conflicts", "*.json"))
	for _, nf := range notes {
		var n struct{ Path, Reason string }
		if b, err := os.ReadFile(nf); err != nil || json.Unmarshal(b, &n) != nil || n.Path == "" || strings.HasPrefix(n.Reason, "damaged") {
			continue
		}
		content := strings.TrimSuffix(nf, ".json")
		if err := copyTo(content, filepath.Join(mnt, filepath.Clean("/"+n.Path))); err != nil {
			log.Printf("retry-refused: %s: %v", n.Path, err)
			failed++
			continue
		}
		os.Remove(content)
		os.Remove(nf)
		sent++
	}
	return
}

func copyTo(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// ---------- status ----------

func (j *Journal) status() map[string]any {
	j.mu.Lock()
	defer j.mu.Unlock()
	inflight := 0
	for range j.busy {
		inflight++
	}
	s := map[string]any{"pending": j.count, "pendingBytes": j.bytes, "uploading": inflight, "uploaded": j.uploaded,
		"conflicts": j.conflicts, "merged": j.merged, "refused": j.refused, "conflictsDir": j.cdir, "lastError": j.lastErr, "journal": j.dir}
	if j.lastErrAt != 0 {
		s["lastErrorAt"] = time.UnixMilli(j.lastErrAt).UTC().Format(time.RFC3339)
	}
	if len(j.refusedList) > 0 {
		s["kept"] = j.refusedList
	}
	if j.replayNote != "" {
		s["replay"] = j.replayNote
	}
	until := j.pause
	if j.pauseW.After(until) {
		until = j.pauseW
	}
	if until.After(time.Now()) {
		s["retryAt"] = until.UTC().Format(time.RFC3339)
		if j.heldWhy != "" {
			s["held"] = j.heldWhy
		}
	}
	return s
}

// writeStatus keeps <cache>/status.json current (about once a second while anything changes), for
// the desktop app and `remotessd-mount -status`.
func (j *Journal) writeStatus(path string, extra func(map[string]any)) {
	var last []byte
	for {
		s := j.status()
		extra(s)
		b, _ := json.MarshalIndent(s, "", "  ")
		if !bytes.Equal(b, last) {
			tmp := path + ".tmp"
			if os.WriteFile(tmp, b, 0o600) == nil {
				os.Rename(tmp, path)
			}
			last = b
		}
		time.Sleep(time.Second)
	}
}

// statusCmd prints the status a running mount wrote, and with sync, waits for its journal to drain.
func statusCmd(cacheDir string, waitSync bool, timeout time.Duration) int {
	b, err := os.ReadFile(filepath.Join(cacheDir, "status.json"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "no status in %s: %v\n", cacheDir, err)
		return 1
	}
	var s map[string]any
	json.Unmarshal(b, &s)
	if waitSync {
		addr, _ := s["stats"].(string)
		if addr == "" {
			fmt.Fprintln(os.Stderr, "status has no stats address")
			return 1
		}
		res, err := controlGet(addr, cacheDir, "/sync?timeout="+url.QueryEscape(timeout.String()), timeout+5*time.Second)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		out, _ := io.ReadAll(res.Body)
		res.Body.Close()
		os.Stdout.Write(out)
		if !bytes.Contains(out, []byte(`"pending":0`)) {
			return 2
		}
		return 0
	}
	if addr, _ := s["stats"].(string); addr != "" && s["mounted"] == nil {
		// A running mount answers with its current state; the file can be a second old.
		if res, err := controlGet(addr, cacheDir, "/status", 2*time.Second); err == nil {
			var live map[string]any
			if json.NewDecoder(res.Body).Decode(&live) == nil && live["journal"] == s["journal"] {
				for k, v := range live {
					s[k] = v
				}
			}
			res.Body.Close()
		}
	}
	w := bufio.NewWriter(os.Stdout)
	defer w.Flush()
	keys := make([]string, 0, len(s))
	for k := range s {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v, _ := json.Marshal(s[k])
		fmt.Fprintf(w, "%-14s %s\n", k, v)
	}
	return 0
}
