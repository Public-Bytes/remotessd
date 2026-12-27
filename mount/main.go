// remotessd-mount: a Linux FUSE mount for a remoteSSD drive.
//
// It talks to the drive Worker's HTTP and WebSocket API (worker/src/drive.js). Reads go through
// these caches:
//   - a content cache on disk, keyed by content hash (inline files by sha256, big files by chunk key),
//     which never needs to be checked again because content under a hash never changes;
//   - a metadata cache of whole folder listings, trusted only while the change feed is connected;
//     a change made elsewhere drops the affected folder, and a feed disconnect drops everything;
//   - whole-chunk reads with read-ahead of the next chunks when a file is read in order.
//
// Writes go to a local staging file while the file is open. On close the content goes into a durable
// local journal and close returns; a background uploader sends it to the drive (journal.go, which
// also describes the ordering rules). Creating and writing lock files still waits for the drive.
// Big files are split by content-defined chunking (cdc.go, about 1 MB per chunk), so after an edit
// or an insert only the chunks the drive doesn't have yet are uploaded.
package main

import (
	"bytes"
	"compress/gzip"
	"container/list"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

const (
	inlineMax   = 64 << 10
	readAhead   = 16 // chunks (about 1 MB each)
	walkMisses  = 16 // listings lookups fetch within walkWindow that start a tree fetch
	walkWindow  = 2 * time.Second
	rangeBlock  = 128 << 10 // a read at a random offset of an uncached chunk fetches these blocks only
	rangeFill   = 3         // ranged reads of one chunk after which the whole chunk is fetched
	tmpInoStart = 1 << 48   // inode numbers from here up are chosen by clients (see newIno)
	nameMax     = 255
	// A file's chunk list is one SQLite row on the drive, which caps a file at about 100 GB.
	maxFileSize = 64 << 30

	pingEvery    = 10 * time.Second // change feed keepalive
	feedDeadline = 25 * time.Second // feed counts as down after this long with no message
)

// ---------- drive API ----------

type Meta struct {
	ID      int64   `json:"id"`
	Path    string  `json:"path"`
	Kind    string  `json:"kind"`
	Mode    uint32  `json:"mode"`
	Size    int64   `json:"size"`
	Version int64   `json:"version"`
	Chunks  []Chunk `json:"chunks"`
	Hash    string  `json:"hash"`
	Inline  bool    `json:"inline"`
	Mtime   int64   `json:"mtime"`
	Ctime   int64   `json:"ctime"`
	Atime   int64   `json:"atime"` // 0 = same as mtime
	Data    []byte  `json:"data,omitempty"`
	Errno   string  `json:"errno,omitempty"`
	Parent  string  `json:"parent,omitempty"` // set in tree answers
	Own     bool    `json:"own,omitempty"`    // a link made with this mount's key (see view)
	tmpIno  uint64  // set for a file or folder created here and not yet on the drive
	gone    bool    // deleted or replaced while still open here (link count 0)
	pr      *jrec   // content still in the write-back journal, not on the drive yet
	// A link that leaves the drive, shown as a read-only file holding its text (see view).
	linkFile bool

	// Set on a commit answer: the drive merged this save with another (Saved is this save's own
	// version), or this save replaced a version made elsewhere since its base (last save wins).
	Merged    bool  `json:"merged,omitempty"`
	Saved     int64 `json:"saved,omitempty"`
	Overwrote int64 `json:"overwrote,omitempty"`
}

// Chunk is one piece of a big file: its R2 key (<drive>/c/<sha256>) and size. On the wire it is
// the pair [key, size].
type Chunk struct {
	Key  string
	Size int64
}

func (c *Chunk) UnmarshalJSON(b []byte) error {
	var a [2]json.RawMessage
	if err := json.Unmarshal(b, &a); err != nil {
		return err
	}
	if err := json.Unmarshal(a[0], &c.Key); err != nil {
		return err
	}
	return json.Unmarshal(a[1], &c.Size)
}

func (c Chunk) MarshalJSON() ([]byte, error) { return json.Marshal([]any{c.Key, c.Size}) }

// chunkAt returns the index of the chunk holding byte pos and that chunk's start offset.
func (m *Meta) chunkAt(pos int64) (int, int64) {
	start := int64(0)
	for i, c := range m.Chunks {
		if pos < start+c.Size {
			return i, start
		}
		start += c.Size
	}
	return len(m.Chunks), start
}

type Counters struct {
	mu   sync.Mutex
	Net  map[string]int64 `json:"net"` // requests sent to the drive, by op
	Hit  map[string]int64 `json:"hit"` // answers served from the local cache, by kind
	Misc map[string]int64 `json:"misc"`
	Lat  map[string]*latStat
}

// latStat is the time the mount spent answering one kind of FUSE request.
type latStat struct {
	N     int64   `json:"n"`
	SumMs float64 `json:"sumMs"`
	MaxMs float64 `json:"maxMs"`
	Over5 int64   `json:"over5ms"`
}

func (c *Counters) lat(op string, t0 time.Time) {
	ms := float64(time.Since(t0).Microseconds()) / 1000
	c.mu.Lock()
	l := c.Lat[op]
	if l == nil {
		l = &latStat{}
		c.Lat[op] = l
	}
	l.N++
	l.SumMs += ms
	l.MaxMs = max(l.MaxMs, ms)
	if ms > 5 {
		l.Over5++
	}
	c.mu.Unlock()
}

func (c *Counters) add(m map[string]int64, k string, n int64) { c.mu.Lock(); m[k] += n; c.mu.Unlock() }
func (c *Counters) net(op string)                             { c.add(c.Net, op, 1) }
func (c *Counters) hit(k string)                              { c.add(c.Hit, k, 1) }
func (c *Counters) misc(k string, n int64)                    { c.add(c.Misc, k, n) }
func (c *Counters) snapshot(reset bool) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	sum := func(m map[string]int64) (t int64) {
		for _, v := range m {
			t += v
		}
		return
	}
	cp := func(m map[string]int64) map[string]int64 {
		o := map[string]int64{}
		for k, v := range m {
			o[k] = v
		}
		return o
	}
	lat := map[string]latStat{}
	for k, v := range c.Lat {
		lat[k] = *v
	}
	out := map[string]any{"net": cp(c.Net), "hit": cp(c.Hit), "misc": cp(c.Misc), "netTotal": sum(c.Net), "hitTotal": sum(c.Hit), "fuseMs": lat}
	if reset {
		c.Net, c.Hit, c.Misc, c.Lat = map[string]int64{}, map[string]int64{}, map[string]int64{}, map[string]*latStat{}
	}
	return out
}

type API struct {
	base, key, drive, cid string
	hc                    *http.Client
	bulk                  *http.Client // chunk transfers, on their own connections so small requests don't queue behind them
	sem                   chan struct{}
	cnt                   *Counters
	keyDrive              atomic.Value // the drive's own name, when drive is "-" (see chunkPrefix)
	// Uploads a program is waiting for (a lock file's content). While there are any, background
	// uploads start no new transfers, so the waiting one gets the upload link (see holdBulk).
	urgent atomic.Int32
	// Set for an end-to-end encrypted drive: requests and answers are translated (e2ee_api.go). Swapped for
	// the new key when a re-key finishes; keyFile is kept to open the new envelope.
	crypt   atomic.Pointer[driveCrypt]
	keyFile []byte
	reload  sync.Mutex
}

// chunkPrefix is the start of the drive's chunk keys: its own name. A key for one drive may name it "-"
// in requests, but chunk keys always carry the real name, so it is asked for once (GET /api/me).
func (a *API) chunkPrefix() string {
	if a.drive != "-" {
		return a.drive
	}
	if v, ok := a.keyDrive.Load().(string); ok {
		return v
	}
	req, _ := http.NewRequest("GET", a.base+"/api/me", nil)
	setAuth(req.Header, a.key)
	if res, err := a.hc.Do(req); err == nil {
		var me struct {
			Drive string `json:"drive"`
		}
		err = json.NewDecoder(res.Body).Decode(&me)
		res.Body.Close()
		if err == nil && res.StatusCode == 200 && me.Drive != "" {
			a.keyDrive.Store(me.Drive)
			return me.Drive
		}
	}
	return a.drive // the upload is refused and tried again later
}

// holdBulk waits, up to a minute, while an upload someone waits for is running.
func (a *API) holdBulk() {
	for i := 0; i < 3000 && a.urgent.Load() > 0; i++ {
		time.Sleep(20 * time.Millisecond)
	}
}

type apiErr struct {
	status  int
	errno   string
	missing []string      // chunk keys the drive lacks (EMISSING)
	retry   time.Duration // how long the drive asked us to wait (Retry-After, or retry_after in the body)
}

func (e *apiErr) Error() string { return fmt.Sprintf("drive: %d %s", e.status, e.errno) }

var errnos = map[string]syscall.Errno{"ENOENT": syscall.ENOENT, "EEXIST": syscall.EEXIST, "ENOTEMPTY": syscall.ENOTEMPTY,
	"EISDIR": syscall.EISDIR, "ENOTDIR": syscall.ENOTDIR, "EINVAL": syscall.EINVAL, "ECONFLICT": syscall.EBUSY, "EQUOTA": syscall.EDQUOT}

// retryAfter reads the wait the drive asked for: the Retry-After header in seconds, else the body's
// retry_after.
func retryAfter(h http.Header, body *float64) time.Duration {
	if n, err := strconv.ParseFloat(h.Get("Retry-After"), 64); err == nil && n > 0 {
		return time.Duration(n * float64(time.Second))
	}
	if body != nil && *body > 0 {
		return time.Duration(*body * float64(time.Second))
	}
	return 0
}

// netErr reports a failure to reach the drive (as opposed to an answer from it).
func netErr(err error) bool {
	var ae *apiErr
	return err != nil && !errors.As(err, &ae)
}

func toErrno(err error) syscall.Errno {
	var ae *apiErr
	if errors.As(err, &ae) {
		if e, ok := errnos[ae.errno]; ok {
			return e
		}
		if ae.status == 404 {
			return syscall.ENOENT
		}
		if ae.status == 429 {
			return syscall.EDQUOT
		}
	}
	return syscall.EIO
}

// call sends one request. Reads are retried up to 3 times on network errors and 5xx answers.
func (a *API) call(method, op string, q url.Values, body []byte) ([]byte, http.Header, error) {
	return a.callOn(op == "chunk", method, op, q, body)
}

// callOn sends one request, on the bulk connections when bulk is set (big transfers, so that small
// requests don't wait behind their bytes in one connection's send buffer).
func (a *API) callOn(bulk bool, method, op string, q url.Values, body []byte) ([]byte, http.Header, error) {
	var post respFn
	q0, body0 := q, body
	cr := a.crypt.Load()
	if cr != nil {
		var err error
		if q, body, post, err = cr.request(a.chunkPrefix, method, op, q, body); err != nil {
			return nil, nil, err
		}
	}
	a.sem <- struct{}{}
	defer func() { <-a.sem }()
	u := fmt.Sprintf("%s/d/%s/%s?%s", a.base, a.drive, op, q.Encode())
	gz := false
	if len(body) >= 1024 {
		// The upload link is usually the slow one; source files compress several times.
		var zb bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&zb, gzip.BestSpeed)
		zw.Write(body)
		zw.Close()
		if zb.Len() < len(body)*9/10 {
			body, gz = zb.Bytes(), true
			a.cnt.misc("gzUploads", 1)
		}
	}
	tries := 1
	if method == "GET" || op == "chunk" { // a chunk PUT is idempotent
		tries = 3
	}
	var lastErr error
	busy := 0
	for t := 0; t < tries; t++ {
		a.cnt.net(op)
		var rd io.Reader
		if body != nil {
			rd = bytes.NewReader(body)
		}
		req, _ := http.NewRequest(method, u, rd)
		setAuth(req.Header, a.key)
		req.Header.Set("x-client", a.cid)
		if gz {
			req.Header.Set("x-gz", "1")
		}
		if cr != nil {
			req.Header.Set("x-e2ee", strconv.Itoa(cr.epoch))
		}
		t0 := time.Now()
		hc := a.hc
		if bulk && a.bulk != nil {
			hc = a.bulk
		}
		res, err := hc.Do(req)
		a.cnt.misc("ms_"+op, time.Since(t0).Milliseconds())
		if err != nil {
			lastErr = err
			a.cnt.misc("netErrors", 1)
			continue
		}
		b, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			lastErr = err
			a.cnt.misc("netErrors", 1)
			continue
		}
		a.cnt.misc("bytesDown", int64(len(b)))
		a.cnt.misc("bytesUp", int64(len(body)))
		if res.StatusCode >= 500 {
			lastErr = &apiErr{status: res.StatusCode, errno: "EIO", retry: retryAfter(res.Header, nil)}
			log.Printf("%s %s: %d %s", op, q.Get("path"), res.StatusCode, string(b[:min(len(b), 200)]))
			if res.StatusCode == 503 && bytes.Contains(b, []byte(`"EBUSY"`)) && busy < 5 {
				// The drive turned the request away without running it: safe to send again, even a
				// rename or a create.
				busy++
				tries++
				a.cnt.misc("busyRetries", 1)
				time.Sleep(time.Duration(100<<busy) * time.Millisecond)
			}
			continue
		}
		if res.StatusCode != 200 {
			var m struct {
				Errno      string  `json:"errno"`
				RetryAfter float64 `json:"retry_after"`
			}
			json.Unmarshal(b, &m)
			if res.StatusCode == 429 {
				log.Printf("drive refused request (429): cap reached")
			}
			// The drive key changed (a re-key finished): open the new envelope and send the request again.
			if cr != nil && res.StatusCode == 409 && m.Errno == "EE2EEKEY" && a.reloadE2EE(cr) == nil {
				<-a.sem
				defer func() { a.sem <- struct{}{} }()
				return a.callOn(bulk, method, op, q0, body0)
			}
			return b, res.Header, &apiErr{status: res.StatusCode, errno: m.Errno, retry: retryAfter(res.Header, &m.RetryAfter)}
		}
		if post != nil {
			if b, err = post(b, res.Header); err != nil {
				log.Printf("%s: %v", op, err)
				return nil, nil, &apiErr{status: 200, errno: "EIO"}
			}
		}
		return b, res.Header, nil
	}
	log.Printf("%s %s failed: %v", op, q.Get("path"), lastErr)
	return nil, nil, lastErr
}

// listPage is the most entries one list request asks for (the drive's own maximum), so a long folder
// comes in several answers of bounded size. A drive that doesn't page ignores limit and sends no next.
const listPage = 10000

// listDir fetches a folder's entries, with the bytes of its small files, following the drive's pages.
func (a *API) listDir(dir string) ([]*Meta, error) {
	q := url.Values{"path": {dir}, "data": {"1"}, "limit": {strconv.Itoa(listPage)}}
	var all []*Meta
	for {
		b, _, err := a.call("GET", "list", q, nil)
		if err != nil {
			return nil, err
		}
		var res struct {
			Entries []*Meta `json:"entries"`
			Next    string  `json:"next"`
		}
		if err := json.Unmarshal(b, &res); err != nil {
			return nil, err
		}
		all = append(all, res.Entries...)
		if res.Next == "" {
			return all, nil
		}
		q.Set("cursor", res.Next)
	}
}

func (a *API) meta(method, op string, q url.Values, body []byte) (*Meta, error) {
	b, _, err := a.call(method, op, q, body)
	if err != nil {
		return nil, err
	}
	var m Meta
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return &m, nil
}

// ---------- batched changes ----------

// Batcher sends file commits and folder creations to the drive in batch requests. Changes that are
// waiting at the same moment (many files closed at once) go out together in one request, which the
// drive applies in one call and answers only after they are durable. close() still waits for its
// own item's answer, so nothing is acknowledged before the drive has it.
// At most max batch requests are in flight; while they are, new items queue up and form the next
// batch. Priority items (someone waits for them, or hot journal records) go in batches of their own
// ahead of the queue, with 2 more requests in flight, so they don't wait behind a backlog.
type bItem struct {
	hdr   map[string]any
	data  []byte // bytes of an inline file
	done  chan bRes
	after func(*Meta, error)
	pri   bool
}

type bRes struct {
	m   *Meta
	err error
}

type Batcher struct {
	api      *API
	cnt      *Counters
	mu       sync.Mutex
	q        []*bItem
	hq       []*bItem // priority items
	inflight int
	hotIn    int // priority requests in the 2 extra slots
	max      int
	dirs     int // folder creations sent or queued and not answered yet
	idle     *sync.Cond
}

func newBatcher(api *API, cnt *Counters, max int) *Batcher {
	b := &Batcher{api: api, cnt: cnt, max: max}
	b.idle = sync.NewCond(&b.mu)
	return b
}

func (b *Batcher) add(it *bItem) {
	b.mu.Lock()
	if it.hdr["op"] == "mkdir" {
		b.dirs++
	}
	if it.pri {
		b.hq = append(b.hq, it)
	} else {
		b.q = append(b.q, it)
	}
	b.kick()
	b.mu.Unlock()
}

// bump moves a queued item ahead, as a priority item.
func (b *Batcher) bump(it *bItem) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if it.pri {
		return
	}
	it.pri = true
	for i, x := range b.q {
		if x == it {
			b.q = append(b.q[:i:i], b.q[i+1:]...)
			b.hq = append(b.hq, it)
			b.kick()
			return
		}
	}
}

// do queues one item and waits for the drive's answer to it.
func (b *Batcher) do(hdr map[string]any, data []byte) (*Meta, error) {
	it := &bItem{hdr: hdr, data: data, done: make(chan bRes, 1), pri: true}
	b.add(it)
	r := <-it.done
	return r.m, r.err
}

// drainDirs waits until every folder creation made so far is on the drive. Changes that need a
// folder to exist there (rename, rmdir, attr, fsync) call it first.
func (b *Batcher) drainDirs() {
	b.mu.Lock()
	for b.dirs > 0 {
		b.idle.Wait()
	}
	b.mu.Unlock()
}

// kick starts batch requests while there are free slots. Call with b.mu held.
func (b *Batcher) kick() {
	take := func(q *[]*bItem) []*bItem {
		n, nb := 0, 0
		for n < len(*q) && n < 500 && (n == 0 || nb+len((*q)[n].data) <= 4<<20) {
			nb += len((*q)[n].data)
			n++
		}
		items := append([]*bItem(nil), (*q)[:n]...)
		clear((*q)[:n])
		*q = (*q)[n:]
		return items
	}
	for len(b.hq) > 0 && b.hotIn < 2 {
		b.hotIn++
		go b.send(take(&b.hq), true)
	}
	for b.inflight < b.max && len(b.hq)+len(b.q) > 0 {
		if len(b.hq) == 0 && b.api.urgent.Load() > 0 {
			break // started again by endUrgent
		}
		b.inflight++
		if len(b.hq) > 0 {
			go b.send(take(&b.hq), false)
		} else {
			go b.send(take(&b.q), false)
		}
	}
}

func (b *Batcher) send(items []*bItem, extra bool) {
	hdrs := make([]map[string]any, len(items))
	var data bytes.Buffer
	for i, it := range items {
		hdrs[i] = it.hdr
		data.Write(it.data)
	}
	hj, _ := json.Marshal(map[string]any{"items": hdrs})
	body := make([]byte, 4, 4+len(hj)+data.Len())
	body[0], body[1], body[2], body[3] = byte(len(hj)>>24), byte(len(hj)>>16), byte(len(hj)>>8), byte(len(hj))
	body = append(append(body, hj...), data.Bytes()...)
	b.cnt.misc("batchItems", int64(len(items)))
	rb, _, err := b.api.callOn(!items[0].pri && len(body) > 256<<10, "POST", "batch", url.Values{}, body)
	var r struct {
		Results []struct {
			Meta
			Status  int      `json:"status"`
			Missing []string `json:"missing"`
		} `json:"results"`
	}
	if err == nil {
		if e := json.Unmarshal(rb, &r); e != nil {
			err = e
		} else if len(r.Results) != len(items) {
			err = fmt.Errorf("batch: %d results for %d items", len(r.Results), len(items))
		}
	}
	ndirs := 0
	for i, it := range items {
		res := bRes{err: err}
		if err == nil {
			x := r.Results[i]
			if x.Status != 200 {
				res.err = &apiErr{status: x.Status, errno: x.Errno, missing: x.Missing}
			} else {
				m := x.Meta
				res.m = &m
			}
		}
		if it.hdr["op"] == "mkdir" {
			ndirs++
		}
		if it.after != nil {
			it.after(res.m, res.err)
		}
		if it.done != nil {
			it.done <- res
		}
	}
	b.mu.Lock()
	if extra {
		b.hotIn--
	} else {
		b.inflight--
	}
	b.dirs -= ndirs
	if b.dirs == 0 {
		b.idle.Broadcast()
	}
	b.kick()
	b.mu.Unlock()
}

// ---------- read-ahead work queue ----------

type workQ struct {
	mu    sync.Mutex
	cond  *sync.Cond
	items []func()
}

func newWorkQ(workers int) *workQ {
	w := &workQ{}
	w.cond = sync.NewCond(&w.mu)
	for i := 0; i < workers; i++ {
		go func() {
			for {
				w.mu.Lock()
				for len(w.items) == 0 {
					w.cond.Wait()
				}
				fn := w.items[0]
				w.items = w.items[1:]
				w.mu.Unlock()
				fn()
			}
		}()
	}
	return w
}

func (w *workQ) push(fn func()) {
	w.mu.Lock()
	w.items = append(w.items, fn)
	w.mu.Unlock()
	w.cond.Signal()
}

// ---------- content cache on disk ----------

type DiskCache struct {
	dir   string
	max   int64
	mu    sync.Mutex
	lru   *list.List
	idx   map[string]*list.Element
	bytes int64
}

type ce struct {
	name string
	size int64
}

func newDiskCache(dir string, max int64) *DiskCache {
	c := &DiskCache{dir: dir, max: max, lru: list.New(), idx: map[string]*list.Element{}}
	os.MkdirAll(dir, 0o700)
	ents, _ := os.ReadDir(dir)
	var found []os.FileInfo
	for _, sub := range ents {
		fs2, _ := os.ReadDir(filepath.Join(dir, sub.Name()))
		for _, f := range fs2 {
			if strings.HasSuffix(f.Name(), ".tmp") {
				os.Remove(filepath.Join(dir, sub.Name(), f.Name()))
				continue
			}
			if info, err := f.Info(); err == nil {
				found = append(found, info)
			}
		}
	}
	// Oldest first at the back, so a smaller -cache-max than last time evicts the oldest entries.
	sort.Slice(found, func(i, j int) bool { return found[i].ModTime().Before(found[j].ModTime()) })
	for _, info := range found {
		c.idx[info.Name()] = c.lru.PushFront(&ce{info.Name(), info.Size()})
		c.bytes += info.Size()
	}
	c.mu.Lock()
	c.evict()
	c.mu.Unlock()
	return c
}

// evict removes least recently used entries until the cache fits. Call with c.mu held.
func (c *DiskCache) evict() {
	for c.bytes > c.max && c.lru.Len() > 0 {
		e := c.lru.Back()
		x := e.Value.(*ce)
		c.lru.Remove(e)
		delete(c.idx, x.name)
		c.bytes -= x.size
		os.Remove(c.path(x.name))
	}
}

func (c *DiskCache) path(name string) string {
	return filepath.Join(c.dir, name[len(name)-2:], name)
}

func (c *DiskCache) has(name string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.idx[name]
	if ok {
		c.lru.MoveToFront(e)
	}
	return ok
}

func (c *DiskCache) readAt(name string, dest []byte, off int64) (int, bool) {
	if !c.has(name) {
		return 0, false
	}
	f, err := os.Open(c.path(name))
	if err != nil {
		return 0, false
	}
	defer f.Close()
	n, err := f.ReadAt(dest, off)
	if err != nil && err != io.EOF {
		return 0, false
	}
	return n, true
}

func (c *DiskCache) get(name string) ([]byte, bool) {
	if !c.has(name) {
		return nil, false
	}
	b, err := os.ReadFile(c.path(name))
	return b, err == nil
}

func (c *DiskCache) put(name string, b []byte) {
	if c.has(name) {
		return
	}
	p := c.path(name)
	os.MkdirAll(filepath.Dir(p), 0o700)
	tmp := p + "." + randHex(6) + ".tmp"
	if os.WriteFile(tmp, b, 0o600) != nil || os.Rename(tmp, p) != nil {
		os.Remove(tmp)
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.idx[name]; ok {
		return
	}
	c.idx[name] = c.lru.PushFront(&ce{name, int64(len(b))})
	c.bytes += int64(len(b))
	c.evict()
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func chunkName(key string) string { return "c_" + key[strings.LastIndex(key, "/")+1:] }

func contentName(m *Meta, chunk int) string {
	if m.Inline || len(m.Chunks) == 0 {
		return "i_" + m.Hash
	}
	return chunkName(m.Chunks[chunk].Key)
}

// ---------- the file system ----------

type dirState struct {
	entries map[string]*Meta // nil until loaded
	loading chan struct{}
	stale   bool
	pending []func(map[string]*Meta)
}

type FS struct {
	api   *API
	cnt   *Counters
	cache *DiskCache
	stage string
	usage usageCache
	uid   uint32
	gid   uint32
	root  *node

	mu   sync.Mutex
	dirs map[string]*dirState
	live atomic.Bool
	// Last listings seen before the change feed went down. They are used only while the drive
	// can't be reached at all, so files already cached stay readable offline; the first answer
	// from the drive, or the feed coming back, replaces them.
	lastKnown map[string]map[string]*Meta
	offline   atomic.Bool

	inflight  sync.Map // content name -> chan struct{}
	rangeMiss sync.Map // chunk content name -> *atomic.Int32: ranged reads of it (see readRange)
	alias     sync.Map // drive id -> inode number a file created here got before its first upload

	missMu     sync.Mutex
	dirMiss    map[string]int
	prefetched map[string]bool

	batch       *Batcher
	j           *Journal // write-back journal; nil = every close waits for the drive
	exclAsync   bool
	nfs         bool // served over NFS (macOS): reads carry no process, see Read
	lockBarrier bool
	ttl         time.Duration
	allLinks    bool     // -symlinks=all: show links that leave the drive as links (see view)
	allowDev    bool     // -allow-devices: let programs here make device nodes on the drive
	linkLogged  sync.Map // links already logged as shown as files

	gen       uint64          // bumped (under mu) by every change to cached listings; tree answers older than a change are not used
	treeRoots map[string]bool // folders whose whole tree was fetched or is being fetched (under mu)
	rdSeen    map[string]bool // folders a program has read the entries of (under mu)
	fileRead  sync.Map        // folders in which a program has read a file's content (dir -> true)
	treeMax   int
	walk      []walkSeen // folders lookups fetched listings of lately (see walkMiss)

	pfq      *workQ
	pfMu     sync.Mutex      // one read-ahead walk at a time
	pfDone   map[string]bool // folders whose files were queued for read-ahead (under pfMu)
	pfAll    map[string]bool // folders whose whole subtree was queued (under pfMu)
	pfNames  sync.Map        // content name -> bytes, queued by read-ahead and not read yet
	pfIssued atomic.Int64
	pfUsed   atomic.Int64
	pfBase   int64
	pfLast   atomic.Value // folder of the last walk started by a program reading a folder
	pfAgain  atomic.Bool  // a walk was asked for while one was running
}

func parentOf(p string) string {
	i := strings.LastIndex(p, "/")
	if i <= 0 {
		return "/"
	}
	return p[:i]
}
func baseOf(p string) string { return p[strings.LastIndex(p, "/")+1:] }
func join(dir, name string) string {
	if dir == "/" {
		return "/" + name
	}
	return dir + "/" + name
}

// listing returns the cached entries of a folder, loading the whole listing with one request when
// it is not cached. Must not be called with f.mu held. The returned map is read under f.mu.
func (f *FS) listing(dir string) (map[string]*Meta, syscall.Errno) {
	if !f.live.Load() && f.offline.Load() {
		f.mu.Lock()
		k := f.lastKnown[dir]
		f.mu.Unlock()
		if k != nil {
			f.cnt.hit("offline")
			return k, 0
		}
	}
	for {
		f.mu.Lock()
		d := f.dirs[dir]
		if d != nil && d.entries != nil && d.loading == nil {
			f.mu.Unlock()
			f.cnt.hit("list")
			return d.entries, 0
		}
		if d != nil && d.loading != nil {
			ch := d.loading
			f.mu.Unlock()
			<-ch
			f.mu.Lock()
			d2 := f.dirs[dir]
			f.mu.Unlock()
			if d2 == nil || d2.entries == nil {
				// The load failed or was dropped by a change; load it ourselves.
				return f.loadDir(dir, nil)
			}
			continue
		}
		d = &dirState{loading: make(chan struct{})}
		f.dirs[dir] = d
		f.mu.Unlock()
		return f.loadDir(dir, d)
	}
}

func (f *FS) loadDir(dir string, d *dirState) (map[string]*Meta, syscall.Errno) {
	live := f.live.Load()
	since := f.j.mark()
	list, err := f.api.listDir(dir)
	f.cnt.misc("listFetch", 1)
	ents := map[string]*Meta{}
	if err == nil {
		for _, m := range list {
			if m.Kind == "f" && m.Data != nil {
				f.cache.put(contentName(m, 0), m.Data)
				m.Data = nil
			}
			ents[baseOf(m.Path)] = m
		}
	}
	var ae *apiErr
	if errors.As(err, &ae) && ae.status == 404 && f.j.localDir(dir) {
		err = nil // a folder that exists so far only through pending uploads
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if err == nil {
		f.j.overlay(dir, ents, since)
	}
	if netErr(err) {
		f.offline.Store(true)
		if k := f.lastKnown[dir]; k != nil {
			f.cnt.hit("offline")
			ents, err = k, nil
			if d != nil {
				d.stale = true // serve it, but don't keep it as a live listing
			}
		}
	} else if err == nil {
		f.offline.Store(false)
	}
	if d == nil {
		if err != nil {
			return nil, toErrno(err)
		}
		return ents, 0
	}
	for _, fn := range d.pending {
		fn(ents)
	}
	d.pending = nil
	close(d.loading)
	d.loading = nil
	if err != nil || d.stale || !live || !f.live.Load() || f.dirs[dir] != d {
		if f.dirs[dir] == d {
			delete(f.dirs, dir)
		}
		if err == nil && len(f.lastKnown) < 20000 {
			f.lastKnown[dir] = ents // not kept as a live listing, but still the best answer while offline
		}
		if err != nil {
			return nil, toErrno(err)
		}
		return ents, 0
	}
	d.entries = ents
	return ents, 0
}

// lookup finds one entry. With the feed connected it uses the folder listing; without it, it asks
// the drive for that one path.
func (f *FS) lookup(p string) (*Meta, syscall.Errno) {
	if p == "/" {
		return &Meta{Kind: "d", Mode: 0o755}, 0
	}
	if !f.live.Load() {
		if m, e, ok := f.j.pending(p); ok {
			return m, e
		}
		if f.offline.Load() {
			if m, e, ok := f.known(p); ok {
				return m, e
			}
		}
		m, err := f.api.meta("GET", "stat", url.Values{"path": {p}}, nil)
		if netErr(err) {
			f.offline.Store(true)
			if m, e, ok := f.known(p); ok {
				return m, e
			}
		} else {
			f.offline.Store(false)
		}
		if err != nil {
			return nil, toErrno(err)
		}
		return m, 0
	}
	f.mu.Lock()
	if d := f.dirs[parentOf(p)]; d != nil && d.entries != nil && d.loading == nil {
		m := d.entries[baseOf(p)]
		f.mu.Unlock()
		f.cnt.hit("meta")
		if m == nil {
			return nil, syscall.ENOENT
		}
		return m, 0
	}
	f.mu.Unlock()
	f.walkMiss(parentOf(p))
	ents, e := f.listing(parentOf(p))
	if e != 0 {
		return nil, e
	}
	f.mu.Lock()
	m := ents[baseOf(p)]
	f.mu.Unlock()
	if m == nil {
		return nil, syscall.ENOENT
	}
	return m, 0
}

type walkSeen struct {
	dir string
	at  time.Time
}

// walkMiss notes a folder whose listing a lookup has to fetch. Many different such folders in a moment (git
// status stats every tracked file, many threads at once, on a mount started with no listings) mean a
// program is going through a tree: the listings of the whole tree under their common folder are then
// fetched in a few large requests, as for a program that reads the folders (see Readdir).
func (f *FS) walkMiss(dir string) {
	if f.treeMax <= 0 {
		return
	}
	now := time.Now()
	f.mu.Lock()
	k, seen := 0, false
	for _, w := range f.walk {
		if now.Sub(w.at) < walkWindow {
			f.walk[k] = w
			k++
			seen = seen || w.dir == dir
		}
	}
	f.walk = f.walk[:k]
	if !seen {
		f.walk = append(f.walk, walkSeen{dir, now})
	}
	if len(f.walk) < walkMisses {
		f.mu.Unlock()
		return
	}
	root := f.walk[0].dir
	for _, w := range f.walk[1:] {
		for root != "/" && !under(w.dir, root) {
			root = parentOf(root)
		}
	}
	f.walk = f.walk[:0]
	covered := f.coveredLocked(root)
	f.mu.Unlock()
	if !covered {
		f.cnt.misc("walkTrees", 1)
		go f.fetchTree(root)
	}
}

// known answers a lookup from the last listings seen, for use while the drive can't be reached.
func (f *FS) known(p string) (*Meta, syscall.Errno, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	k := f.lastKnown[parentOf(p)]
	if k == nil {
		return nil, 0, false
	}
	f.cnt.hit("offline")
	if m := k[baseOf(p)]; m != nil {
		return m, 0, true
	}
	return nil, syscall.ENOENT, true
}

// local applies a change made by this client to a cached folder listing, also when that listing
// is still loading.
func (f *FS) local(dir string, fn func(map[string]*Meta)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if k := f.lastKnown[dir]; k != nil {
		fn(k)
	}
	d := f.dirs[dir]
	if d == nil {
		return
	}
	if d.loading != nil {
		d.pending = append(d.pending, fn)
	}
	if d.entries != nil {
		fn(d.entries)
	}
}

func (f *FS) setEntry(p string, m *Meta) {
	f.local(parentOf(p), func(e map[string]*Meta) { e[baseOf(p)] = m })
	f.bump()
}
func (f *FS) delEntry(p string) {
	f.local(parentOf(p), func(e map[string]*Meta) { delete(e, baseOf(p)) })
	f.bump()
}
func (f *FS) bump() { f.mu.Lock(); f.gen++; f.mu.Unlock() }

// touchDir records locally that an entry was added to or removed from dir; the drive does the same
// to its copy (a folder's mtime and ctime change with its entries).
func (f *FS) touchDir(dir string) {
	if dir == "/" {
		return
	}
	now := time.Now().UnixMilli()
	f.local(parentOf(dir), func(e map[string]*Meta) {
		if m := e[baseOf(dir)]; m != nil {
			c := *m
			c.Mtime, c.Ctime = now, now
			e[baseOf(dir)] = &c
		}
	})
}

// dropDir forgets cached listings for a change made elsewhere.
func (f *FS) dropDir(dir string, subtree bool) {
	for k, d := range f.dirs {
		if k == dir || (subtree && strings.HasPrefix(k, dir+"/")) {
			if d.loading != nil {
				d.stale = true
			} else {
				if d.entries != nil && len(f.lastKnown) < 20000 {
					f.lastKnown[k] = d.entries // still the best answer if the drive becomes unreachable
				}
				delete(f.dirs, k)
			}
		}
	}
}

// ---------- change feed ----------

type event struct {
	Type string `json:"type"`
	Path string `json:"path"`
	To   string `json:"to"`
	Dir  bool   `json:"dir"`
	C    string `json:"c"`
}

func (f *FS) watch() {
	fails := 0
	for {
		t0 := time.Now()
		err := f.watchOnce()
		f.live.Store(false)
		if time.Since(t0) > time.Minute {
			fails = 0 // the feed was up for a while: this is a new outage, not a retry
		}
		f.mu.Lock()
		f.gen++
		for k, d := range f.dirs {
			if d.loading != nil {
				d.stale = true
			} else {
				if d.entries != nil {
					f.lastKnown[k] = d.entries
				}
				delete(f.dirs, k)
			}
		}
		f.mu.Unlock()
		fails++
		log.Printf("change feed down (%v); metadata cache dropped; reconnect %d", err, fails)
		// Keep trying for as long as the mount runs: without the feed every stat and listing
		// goes to the drive.
		time.Sleep(time.Duration(min(fails, 10)) * time.Second)
	}
}

func (f *FS) watchOnce() error {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	wsu := strings.Replace(f.api.base, "http", "ws", 1) + "/d/" + f.api.drive + "/watch?batch=1"
	f.cnt.net("watch")
	wh := http.Header{"x-client": {f.api.cid}}
	if cr := f.api.crypt.Load(); cr != nil {
		wh.Set("x-e2ee", strconv.Itoa(cr.epoch)) // this mount decrypts: it gets the events as stored
	}
	setAuth(wh, f.api.key)
	c, _, err := websocket.Dial(ctx, wsu, &websocket.DialOptions{HTTPHeader: wh})
	if err != nil {
		var oe *net.OpError
		if errors.As(err, &oe) {
			f.offline.Store(true) // can't reach the drive: answer from the last listings seen
		}
		return err
	}
	defer c.CloseNow()
	c.SetReadLimit(1 << 20)
	f.mu.Lock()
	f.lastKnown = map[string]map[string]*Meta{}
	f.mu.Unlock()
	f.offline.Store(false)
	f.live.Store(true)
	log.Printf("change feed connected")
	// A dropped network often shows no error on the socket for many minutes, while the drive may
	// already have closed it and changes go unreported. So ping every pingEvery and treat the feed
	// as down when nothing (pong or event) has arrived for feedDeadline.
	var seen atomic.Int64
	seen.Store(time.Now().UnixMilli())
	go func() {
		t := time.NewTicker(pingEvery)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if time.Since(time.UnixMilli(seen.Load())) > feedDeadline {
					log.Printf("change feed: no answer for %v", feedDeadline)
					cancel()
					return
				}
				wctx, wcancel := context.WithTimeout(ctx, feedDeadline)
				err := c.Write(wctx, websocket.MessageText, []byte("ping"))
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	for {
		_, b, err := c.Read(ctx)
		if err != nil {
			return err
		}
		seen.Store(time.Now().UnixMilli())
		if string(b) == "pong" {
			continue
		}
		// The feed is opened with batch=1: a message is one change or an array of changes.
		var evs []event
		if len(b) > 0 && b[0] == '[' {
			if json.Unmarshal(b, &evs) != nil {
				continue
			}
		} else {
			var ev event
			if json.Unmarshal(b, &ev) != nil {
				continue
			}
			evs = []event{ev}
		}
		for _, ev := range evs {
			if c := f.api.crypt.Load(); c != nil {
				if ev.Type == "rekey" {
					go f.api.reloadE2EE(c)
				}
				if !c.decEvent(&ev) {
					continue
				}
			}
			f.cnt.misc("feedEvents", 1)
			if ev.C == f.api.cid {
				continue // our own change, already applied
			}
			f.cnt.misc("feedForeign", 1)
			f.mu.Lock()
			f.gen++
			f.dropDir(parentOf(ev.Path), false)
			f.dropDir(parentOf(parentOf(ev.Path)), false) // holds the folder's own mtime, which changed
			if ev.Type == "rename" {
				f.dropDir(parentOf(ev.To), false)
				f.dropDir(parentOf(parentOf(ev.To)), false)
				if ev.Dir {
					f.dropDir(ev.Path, true)
					f.dropDir(ev.To, true)
				}
			}
			if ev.Type == "delete" || ev.Type == "subtree" { // subtree: a whole tree appeared at once (server-side clone)
				f.dropDir(ev.Path, true)
			}
			f.mu.Unlock()
			go f.notify(ev.Path)
			if ev.To != "" {
				go f.notify(ev.To)
			}
		}
	}
}

// notify tells the kernel to forget what it cached for a path changed elsewhere.
func (f *FS) notify(p string) {
	parent := &f.root.Inode
	parts := strings.Split(strings.Trim(parentOf(p), "/"), "/")
	for _, s := range parts {
		if s == "" {
			continue
		}
		if parent = parent.GetChild(s); parent == nil {
			return
		}
	}
	parent.NotifyEntry(baseOf(p))
	if ch := parent.GetChild(baseOf(p)); ch != nil {
		if cn, ok := ch.Operations().(*node); ok {
			cn.mu.Lock()
			cn.changedAt = time.Now()
			cn.mu.Unlock()
		}
		ch.NotifyContent(0, 0)
	}
}

// ---------- content reads ----------

// once makes concurrent fetches of the same content share one request.
func (f *FS) once(name string, fetch func() error) error {
	ch := make(chan struct{})
	if v, loaded := f.inflight.LoadOrStore(name, ch); loaded {
		<-v.(chan struct{})
		if f.cache.has(name) {
			return nil
		}
		return fetch()
	}
	defer func() { f.inflight.Delete(name); close(ch) }()
	return fetch()
}

func (f *FS) fetchInline(p string, m *Meta) error {
	name := contentName(m, 0)
	return f.once(name, func() error {
		if f.cache.has(name) {
			return nil
		}
		b, h, err := f.api.call("GET", "read", url.Values{"path": {p}, "inlineOnly": {"1"}}, nil)
		if err != nil {
			return err
		}
		var nm Meta
		json.Unmarshal([]byte(h.Get("x-meta")), &nm)
		if nm.Hash != "" {
			f.cache.put("i_"+nm.Hash, b)
		}
		if nm.Hash != m.Hash {
			return errors.New("changed while reading")
		}
		return nil
	})
}

func (f *FS) fetchChunk(m *Meta, i int) error {
	name := contentName(m, i)
	return f.once(name, func() error {
		if f.cache.has(name) {
			return nil
		}
		b, _, err := f.api.call("GET", "chunk", url.Values{"k": {m.Chunks[i].Key}, "gz": {"1"}}, nil)
		if err != nil {
			return err
		}
		f.cache.put(name, b)
		return nil
	})
}

// readRange answers a read at a random offset of a chunk that is not cached: it fetches only the
// rangeBlock-aligned blocks around the read (one ranged request) and caches them, instead of waiting
// for the whole chunk (about 1 MB, or 4 MB from other clients). After a few such reads in one chunk
// the whole chunk is fetched in the background, as the reads are evidently not that sparse.
func (f *FS) readRange(m *Meta, i int, dest []byte, co int64) (int, error) {
	name := contentName(m, i)
	size := m.Chunks[i].Size
	bs := co &^ (rangeBlock - 1)
	be := min((co+int64(len(dest))+rangeBlock-1)&^(rangeBlock-1), size)
	blk := func(b int64) string { return "b" + strconv.FormatInt(b/rangeBlock, 10) + "_" + name }
	missing := false
	for b := bs; b < be; b += rangeBlock {
		if !f.cache.has(blk(b)) {
			missing = true
			break
		}
	}
	if missing {
		f.cnt.misc("rangeMiss", 1)
		err := f.once(blk(bs)+"-"+strconv.FormatInt(be, 10), func() error {
			b, _, err := f.api.call("GET", "chunk", url.Values{"k": {m.Chunks[i].Key}, "off": {strconv.FormatInt(bs, 10)}, "len": {strconv.FormatInt(be-bs, 10)}}, nil)
			if err != nil {
				return err
			}
			if int64(len(b)) != be-bs {
				return errors.New("short range read")
			}
			for x := bs; x < be; x += rangeBlock {
				f.cache.put(blk(x), b[x-bs:min(x+rangeBlock, be)-bs])
			}
			return nil
		})
		if err != nil {
			return 0, err
		}
		if v, _ := f.rangeMiss.LoadOrStore(name, new(atomic.Int32)); v.(*atomic.Int32).Add(1) == rangeFill {
			go f.fetchChunk(m, i)
		}
	} else {
		f.cnt.hit("block")
	}
	n := 0
	for pos := co; pos < co+int64(len(dest)) && pos < size; {
		b := pos &^ (rangeBlock - 1)
		k, ok := f.cache.readAt(blk(b), dest[pos-co:min(b+rangeBlock, co+int64(len(dest)))-co], pos-b)
		if !ok || k == 0 {
			// Evicted meanwhile (cache smaller than the working set): take the whole chunk.
			if err := f.fetchChunk(m, i); err != nil {
				return n, err
			}
			k2, ok2 := f.cache.readAt(name, dest[pos-co:], pos)
			if !ok2 {
				return n, errors.New("chunk not readable")
			}
			return n + k2, nil
		}
		n += k
		pos += int64(k)
	}
	return n, nil
}

func (f *FS) readHere(dir string) bool { _, ok := f.fileRead.Load(dir); return ok }

// readUnder reports whether a program has read a file's content in root or a folder under it.
func (f *FS) readUnder(root string) bool {
	found := false
	f.fileRead.Range(func(k, _ any) bool {
		d := k.(string)
		found = root == "/" || d == root || strings.HasPrefix(d, root+"/")
		return !found
	})
	return found
}

// noteRead records that a program read a file's content in a folder. The first read in a folder
// whose entries a program listed starts content read-ahead from that folder.
func (f *FS) noteRead(p string) {
	dir := parentOf(p)
	if _, seen := f.fileRead.LoadOrStore(dir, true); seen || !f.live.Load() {
		return
	}
	f.mu.Lock()
	listed := f.rdSeen[dir]
	f.mu.Unlock()
	if listed {
		f.pfLast.Store(dir)
		go f.prefetchFrom(dir)
	}
}

// noteMiss starts folder read-ahead: after the second small file in one folder misses the cache,
// the rest of that folder's small files are fetched in a few large requests.
func (f *FS) noteMiss(p string) {
	if !f.live.Load() {
		return
	}
	dir := parentOf(p)
	f.missMu.Lock()
	f.dirMiss[dir]++
	start := f.dirMiss[dir] >= 2 && !f.prefetched[dir]
	if start {
		f.prefetched[dir] = true
	}
	f.missMu.Unlock()
	if start {
		go f.prefetchDir(dir)
	}
}

func (f *FS) prefetchDir(dir string) {
	f.mu.Lock()
	d := f.dirs[dir]
	if d == nil || d.entries == nil {
		f.mu.Unlock()
		return
	}
	var want, big []*Meta
	for _, m := range d.entries {
		if m.Kind == "f" && m.Inline && m.ID != 0 && m.Size > 0 {
			want = append(want, m)
		}
		if m.Kind == "f" && !m.Inline && len(m.Chunks) == 1 {
			big = append(big, m)
		}
	}
	f.mu.Unlock()
	// Files of one chunk (64 KB to 4 MB) come one request each, four at a time.
	go func() {
		sem := make(chan struct{}, 4)
		for _, m := range big {
			if f.cache.has(contentName(m, 0)) {
				continue
			}
			sem <- struct{}{}
			go func(m *Meta) {
				defer func() { <-sem }()
				f.fetchChunk(m, 0)
				f.cnt.misc("prefetchedChunks", 1)
			}(m)
		}
	}()
	var batches [][]*Meta
	var cur []*Meta
	var nb int64
	for _, m := range want {
		if f.cache.has(contentName(m, 0)) {
			continue
		}
		if len(cur) > 0 && (nb+m.Size > 4<<20 || len(cur) >= 1000) {
			batches = append(batches, cur)
			cur, nb = nil, 0
		}
		cur = append(cur, m)
		nb += m.Size
	}
	if len(cur) > 0 {
		batches = append(batches, cur)
	}
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for _, b := range batches {
		wg.Add(1)
		sem <- struct{}{}
		go func(b []*Meta) {
			defer wg.Done()
			defer func() { <-sem }()
			f.fetchMany(b)
		}(b)
	}
	wg.Wait()
}

func (f *FS) fetchMany(b []*Meta) {
	ch := make(chan struct{})
	var names []string
	var paths []string
	for _, m := range b {
		n := contentName(m, 0)
		if _, loaded := f.inflight.LoadOrStore(n, ch); loaded {
			continue
		}
		names = append(names, n)
		paths = append(paths, m.Path)
	}
	defer func() {
		for _, n := range names {
			f.inflight.Delete(n)
		}
		close(ch)
	}()
	for len(paths) > 0 {
		body, _ := json.Marshal(map[string]any{"paths": paths})
		rb, _, err := f.api.call("POST", "readmany", url.Values{}, body)
		if err != nil {
			return
		}
		var r struct {
			Files []struct {
				Path string `json:"path"`
				Hash string `json:"hash"`
				Data []byte `json:"data"`
			} `json:"files"`
		}
		if json.Unmarshal(rb, &r) != nil || len(r.Files) == 0 {
			return
		}
		got := map[string]bool{}
		for _, x := range r.Files {
			f.cache.put("i_"+x.Hash, x.Data)
			got[x.Path] = true
		}
		f.cnt.misc("prefetchedFiles", int64(len(r.Files)))
		var rest []string
		for _, p := range paths {
			if !got[p] {
				rest = append(rest, p)
			}
		}
		if len(rest) == len(paths) {
			return
		}
		paths = rest
	}
}

// ---------- tree listing and content read-ahead ----------

// coveredLocked reports whether a tree fetch already covers dir. Call with f.mu held.
func (f *FS) coveredLocked(dir string) bool {
	for p := dir; ; p = parentOf(p) {
		if f.treeRoots[p] {
			return true
		}
		if p == "/" {
			return false
		}
	}
}

// fetchTree loads the listings of every folder under root with paginated tree requests (10,000
// entries each, at most treeMax in all) and installs each folder's listing as soon as it is complete.
// Answers are used only if nothing changed in the cached listings since the fetch began.
func (f *FS) fetchTree(root string) {
	f.mu.Lock()
	if f.coveredLocked(root) {
		f.mu.Unlock()
		return
	}
	f.treeRoots[root] = true
	g0 := f.gen
	f.mu.Unlock()
	jg0 := f.j.mark()
	var after []byte
	var curParent string
	var cur map[string]*Meta
	var seenDirs []string // folders found in the tree, waiting to be installed
	grouped := map[string]bool{}
	total := 0
	install := func(final bool) bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.gen != g0 || !f.live.Load() {
			return false
		}
		put := func(p string, ents map[string]*Meta) {
			if f.dirs[p] == nil {
				f.j.overlay(p, ents, jg0)
				f.dirs[p] = &dirState{entries: ents}
				f.cnt.misc("treeDirs", 1)
			}
		}
		// A folder that sorts before the current parent and never appeared as a parent is empty.
		sort.Strings(seenDirs)
		k := 0
		for _, d := range seenDirs {
			if !final && d >= curParent {
				seenDirs[k] = d
				k++
				continue
			}
			if !grouped[d] {
				put(d, map[string]*Meta{})
			}
		}
		seenDirs = seenDirs[:k]
		if final && cur != nil {
			put(curParent, cur)
		}
		return true
	}
	for total < f.treeMax {
		q := url.Values{"path": {root}}
		if after != nil {
			q.Set("after", string(after))
		}
		b, _, err := f.api.call("GET", "tree", q, nil)
		if err != nil {
			return
		}
		var r struct {
			Entries []*Meta  `json:"entries"`
			Next    []string `json:"next"`
		}
		if json.Unmarshal(b, &r) != nil {
			return
		}
		total += len(r.Entries)
		var done []string
		var doneEnts []map[string]*Meta
		for _, m := range r.Entries {
			if m.Parent != curParent || cur == nil {
				if cur != nil {
					done = append(done, curParent)
					doneEnts = append(doneEnts, cur)
				}
				curParent, cur = m.Parent, map[string]*Meta{}
				grouped[curParent] = true
			}
			cur[baseOf(m.Path)] = m
			if m.Kind == "d" {
				seenDirs = append(seenDirs, m.Path)
			}
		}
		f.mu.Lock()
		ok := f.gen == g0 && f.live.Load()
		if ok {
			for i, d := range done {
				if f.dirs[d] == nil {
					f.j.overlay(d, doneEnts[i], jg0)
					f.dirs[d] = &dirState{entries: doneEnts[i]}
					f.cnt.misc("treeDirs", 1)
				}
			}
		}
		f.mu.Unlock()
		if !ok || !install(r.Next == nil) {
			f.cnt.misc("treeAborted", 1)
			return
		}
		if f.readUnder(root) { // content read-ahead only for a tree a program is reading files in
			go f.prefetchFrom(root)
		}
		if r.Next == nil {
			return
		}
		after, _ = json.Marshal(r.Next)
	}
}

// pfDecay is not used: forgetting unread read-ahead let a file watcher, which lists a folder after
// every change, fetch another pfBase of content each minute. Unread read-ahead now stays counted, so
// more read-ahead needs some of it to be read first (demand misses still start folder read-ahead).
func (f *FS) pfDecay() {
	last := int64(-1)
	for range time.Tick(time.Minute) {
		u := f.pfUsed.Load()
		if u == last {
			f.pfIssued.Store(u)
		}
		last = u
	}
}

// pfUse records that read-ahead content was used, which lets read-ahead run further ahead.
// Every 8 MB of read-ahead used, the last walk runs again, so read-ahead keeps going inside a large
// folder that a program reads without listing any other folder.
func (f *FS) pfUse(name string) {
	if v, ok := f.pfNames.LoadAndDelete(name); ok {
		n := v.(int64)
		u := f.pfUsed.Add(n)
		if (u-n)>>23 != u>>23 {
			if d, ok := f.pfLast.Load().(string); ok {
				go f.prefetchFrom(d)
			}
		}
	}
}

// prefetchFrom queues the content of the files under root (in name order, folder by folder, as far
// as listings are cached) for read-ahead by the worker pool. It is bounded: read-ahead that has not
// been read yet may not exceed pfBase plus twice what read-ahead has already delivered and was read,
// so reading one folder fetches at most pfBase ahead, while a walk that reads everything (grep -r)
// lets it run further ahead. Files over 16 MB get their first chunk only.
func (f *FS) prefetchFrom(root string) {
	if !f.pfMu.TryLock() {
		f.pfAgain.Store(true)
		return
	}
	f.prefetchWalk(root)
	for f.pfAgain.Swap(false) {
		if d, ok := f.pfLast.Load().(string); ok {
			f.prefetchWalk(d)
		}
	}
	f.pfMu.Unlock()
}

func (f *FS) prefetchWalk(root string) {
	var inl []*Meta
	var nb int64
	flush := func() {
		if len(inl) > 0 {
			b := inl
			f.pfq.push(func() { f.fetchMany(b) })
			inl, nb = nil, 0
		}
	}
	over := func() bool {
		used := f.pfUsed.Load()
		return f.pfIssued.Load()-used > min(f.pfBase+2*used, 1<<30)
	}
	queue := func(name string, size int64, fn func()) bool {
		if f.cache.has(name) {
			return false
		}
		if _, dup := f.pfNames.LoadOrStore(name, size); dup {
			return false
		}
		f.pfIssued.Add(size)
		if fn != nil {
			f.pfq.push(fn)
		}
		return true
	}
	// walk queues d's files and then its subfolders'; it returns false once the budget is used up,
	// and whether d's whole subtree has been queued (such a subtree is skipped from then on).
	var walk func(d string) (bool, bool)
	walk = func(d string) (bool, bool) {
		if f.pfAll[d] {
			return true, true
		}
		f.mu.Lock()
		ds := f.dirs[d]
		if ds == nil || ds.entries == nil || ds.loading != nil {
			f.mu.Unlock()
			return true, false
		}
		names := make([]string, 0, len(ds.entries))
		for k := range ds.entries {
			names = append(names, k)
		}
		ms := make([]*Meta, 0, len(names))
		sort.Strings(names)
		for _, k := range names {
			ms = append(ms, ds.entries[k])
		}
		f.mu.Unlock()
		if !f.pfDone[d] {
			for _, m := range ms {
				if m.Kind != "f" || m.ID == 0 || m.Size == 0 {
					continue
				}
				if over() {
					flush()
					return false, false
				}
				if m.Inline || len(m.Chunks) == 0 {
					if !queue(contentName(m, 0), m.Size, nil) {
						continue
					}
					inl = append(inl, m)
					nb += m.Size
					if nb >= 4<<20 || len(inl) >= 1000 {
						flush()
					}
					continue
				}
				nch := len(m.Chunks)
				if m.Size > 16<<20 {
					nch = 1
				}
				for i := 0; i < nch; i++ {
					mm, ii := m, i
					queue(contentName(m, i), m.Chunks[i].Size, func() { f.fetchChunk(mm, ii) })
				}
			}
			f.pfDone[d] = true
		}
		complete := true
		for _, m := range ms {
			if m.Kind == "d" {
				ok, c := walk(join(d, baseOf(m.Path)))
				if !ok {
					return false, false
				}
				complete = complete && c
			}
		}
		if complete {
			f.pfAll[d] = true
		}
		return true, complete
	}
	ok, _ := walk(root)
	// Then the folders that come after root in a walk of the tree the program is reading: root's
	// later siblings, then its parent's later siblings, up to the top folder the program has read.
	for d := root; ok && d != "/"; d = parentOf(d) {
		p := parentOf(d)
		var later []string
		f.mu.Lock()
		ds := f.dirs[p]
		seen := f.rdSeen[p]
		if seen && ds != nil && ds.entries != nil {
			for k, m := range ds.entries {
				if m.Kind == "d" && k > baseOf(d) {
					later = append(later, k)
				}
			}
		}
		f.mu.Unlock()
		if !seen {
			break
		}
		sort.Strings(later)
		for _, k := range later {
			if ok, _ = walk(join(p, k)); !ok {
				break
			}
		}
	}
	flush()
}

// readContent reads from a file's content at the given version, from the disk cache when possible.
func (f *FS) readContent(p string, m *Meta, dest []byte, off int64, seq bool) (int, error) {
	if off >= m.Size {
		return 0, nil
	}
	if m.pr != nil && m.pr.Op == "mvd" {
		// Renamed here, maybe not on the drive yet: read the source, which is at its old name on
		// the drive until the rename is done.
		r := m.pr
		f.j.mu.Lock()
		src, at := r.srcM, p
		if r.state != jDone {
			at = r.From
		}
		f.j.mu.Unlock()
		if src == nil {
			return 0, errors.New("renamed content not readable")
		}
		return f.readContent(at, src, dest, off, seq)
	}
	if m.pr != nil {
		// Content still in the journal; once uploaded, it is gone from there and the drive has it.
		if k, ok := f.j.readMem(m.pr, dest, off); ok {
			f.cnt.hit("journal")
			return k, nil
		}
		if df, err := os.Open(m.pr.data(f.j)); err == nil && !m.pr.Mem {
			k, err := df.ReadAt(dest, off)
			df.Close()
			if err == nil || err == io.EOF {
				f.cnt.hit("journal")
				return k, nil
			}
		}
		f.j.mu.Lock()
		up := m.pr.up
		f.j.mu.Unlock()
		if up == nil {
			return 0, errors.New("pending content not readable")
		}
		m = up
	}
	if m.Inline || len(m.Chunks) == 0 {
		name := contentName(m, 0)
		f.pfUse(name)
		if n, ok := f.cache.readAt(name, dest, off); ok {
			f.cnt.hit("data")
			return n, nil
		}
		f.cnt.misc("dataMiss", 1)
		f.noteMiss(p)
		if err := f.fetchInline(p, m); err != nil {
			return 0, err
		}
		n, ok := f.cache.readAt(name, dest, off)
		if !ok {
			// Evicted already (cache smaller than the working set): read it without the cache.
			b, h, err := f.api.call("GET", "read", url.Values{"path": {p}, "inlineOnly": {"1"}}, nil)
			if err != nil {
				return 0, err
			}
			var nm Meta
			json.Unmarshal([]byte(h.Get("x-meta")), &nm)
			if nm.Hash != m.Hash {
				return 0, errors.New("changed while reading")
			}
			if off >= int64(len(b)) {
				return 0, nil
			}
			return copy(dest, b[off:]), nil
		}
		return n, nil
	}
	end := min(off+int64(len(dest)), m.Size)
	total := 0
	for pos := off; pos < end; {
		i, cstart := m.chunkAt(pos)
		if i >= len(m.Chunks) {
			break
		}
		name := contentName(m, i)
		f.pfUse(name)
		if !f.cache.has(name) {
			f.cnt.misc("dataMiss", 1)
			if _, filling := f.inflight.Load(name); !seq && !filling && m.Chunks[i].Size > 2*rangeBlock {
				cend := min(cstart+m.Chunks[i].Size, end)
				n, err := f.readRange(m, i, dest[pos-off:cend-off], pos-cstart)
				if err != nil {
					return total, err
				}
				total += n
				pos += int64(n)
				if n == 0 {
					break
				}
				continue
			}
			if err := f.fetchChunk(m, i); err != nil {
				return total, err
			}
		} else {
			f.cnt.hit("data")
		}
		if seq {
			for j := i + 1; j <= i+readAhead && j < len(m.Chunks); j++ {
				if !f.cache.has(contentName(m, j)) {
					go f.fetchChunk(m, j)
				}
			}
		}
		cend := min(cstart+m.Chunks[i].Size, end)
		n, ok := f.cache.readAt(name, dest[pos-off:cend-off], pos-cstart)
		if !ok {
			// Evicted already (cache smaller than the working set): read it without the cache.
			b, _, err := f.api.call("GET", "chunk", url.Values{"k": {m.Chunks[i].Key}}, nil)
			if err != nil {
				return total, err
			}
			if co := pos - cstart; co < int64(len(b)) {
				n = copy(dest[pos-off:cend-off], b[co:])
			}
		}
		total += n
		pos += int64(n)
		if n == 0 {
			break
		}
	}
	return total, nil
}

// ---------- nodes ----------

type node struct {
	fs.Inode
	f *FS

	mu        sync.Mutex
	stage     *stageFile // local copy while open for writing
	refs      int
	dirty     bool
	created   bool // created here with O_CREAT and not yet on the drive
	excl      bool // created with O_EXCL: the first upload must not replace an existing file
	unlinked  bool
	pendMode  *uint32
	pendMtime *int64
	pendCtime int64 // a local attribute change not yet on the drive
	lastVer   int64
	lastKey   string    // the content version last reported for this inode
	changedAt time.Time // when this inode's content was last seen to change
	base      int64     // drive version of the file when it was opened for writing (0 = none)
	meta      *Meta     // what this inode was when last looked up; kept after the name is replaced
	wpid      uint32    // process that last wrote to it
}

type handle struct {
	write   bool
	m       *Meta
	lastEnd int64
}

var _ = (fs.NodeLookuper)((*node)(nil))

func (n *node) path() string { return "/" + n.Path(nil) }

// linkFile reports whether this inode is a link shown as a read-only file (see view).
func (n *node) linkFile() bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.meta != nil && n.meta.linkFile
}

func typeBits(kind string) uint32 {
	switch kind {
	case "d":
		return syscall.S_IFDIR
	case "l":
		return syscall.S_IFLNK
	case "p":
		return syscall.S_IFIFO
	case "s":
		return syscall.S_IFSOCK
	case "c":
		return syscall.S_IFCHR
	case "b":
		return syscall.S_IFBLK
	}
	return syscall.S_IFREG
}

// newIno picks the inode number of a file or folder created here. It is random rather than counted
// so that it can stay the file's number on the drive (the drive gives the entry the id ino-1, and
// ino(m) is id+1) without clashing with numbers other clients picked, and below 2^53 so it survives
// JSON numbers in the drive's JavaScript.
func newIno() uint64 {
	var b [8]byte
	rand.Read(b[:])
	return 1<<52 | binary.LittleEndian.Uint64(b[:])&(1<<52-1)
}

func (f *FS) ino(m *Meta) uint64 {
	if m.ID == 0 && m.tmpIno != 0 {
		return m.tmpIno
	}
	if v, ok := f.alias.Load(m.ID); ok {
		return v.(uint64)
	}
	return uint64(m.ID) + 1
}

func (f *FS) fill(m *Meta, a *fuse.Attr) {
	a.Ino = f.ino(m)
	a.Mode = typeBits(m.Kind) | (m.Mode & 0o7777)
	a.Size = uint64(m.Size)
	a.Blocks = (a.Size + 511) / 512
	a.Blksize = 4096
	a.Nlink = 1
	if m.Kind == "d" {
		a.Nlink = 2
		a.Size = 4096
	}
	if m.Kind == "c" || m.Kind == "b" { // a device node keeps its device number in the size field
		a.Rdev = uint32(m.Size)
		a.Size, a.Blocks = 0, 0
	}
	if m.gone {
		a.Nlink = 0
	}
	sec, ns := uint64(m.Mtime/1000), uint32((m.Mtime%1000)*1e6)
	a.Mtime, a.Mtimensec, a.Atime, a.Atimensec = sec, ns, sec, ns
	if m.Atime != 0 {
		a.Atime, a.Atimensec = uint64(m.Atime/1000), uint32((m.Atime%1000)*1e6)
	}
	ct := max(m.Ctime, m.Mtime)
	a.Ctime, a.Ctimensec = uint64(ct/1000), uint32((ct%1000)*1e6)
	a.Owner = fuse.Owner{Uid: f.uid, Gid: f.gid}
}

// contentKey names one version of a file's content.
func contentKey(m *Meta) string {
	if m.pr != nil {
		return "j" + strconv.FormatInt(m.pr.Seq, 10)
	}
	return strconv.FormatInt(m.ID, 10) + ":" + strconv.FormatInt(m.Version, 10) + ":" + m.Hash + ":" + strconv.FormatInt(m.Size, 10)
}

func (n *node) newChild(ctx context.Context, m *Meta, out *fuse.EntryOut) *fs.Inode {
	n.f.fill(m, &out.Attr)
	ch := n.NewInode(ctx, &node{f: n.f}, fs.StableAttr{Mode: typeBits(m.Kind), Ino: n.f.ino(m)})
	if cn, ok := ch.Operations().(*node); ok {
		cn.mu.Lock()
		cn.seen(m)
		cn.meta = m
		cn.mu.Unlock()
	}
	return ch
}

// current returns what this inode is now. A lookup goes by path, and the path may meanwhile name
// another file (a save that renames a new file over the old one, or a delete): then this inode is
// the old file, which a program that opened or looked it up before the change still gets, as on a
// local disk.
//
// An inode with no name left (replaced or deleted while a program was opening it) has the empty
// path, which is the root folder's: it must not be looked up by path. This was the cause of rare
// empty reads during temp-file-plus-rename saves on the writer's own mount: a reader's open could
// reach the file just after the next save renamed a new file over it, and the root folder's
// attributes (id 0, size 0) were taken for the file's own, because a kept inode number of a file
// created here (>= tmpInoStart) used to match any entry with no drive id.
func (n *node) current() (*Meta, syscall.Errno) {
	ino := n.StableAttr().Ino
	if !n.IsRoot() && n.Path(nil) == "" {
		n.mu.Lock()
		defer n.mu.Unlock()
		if n.meta == nil {
			return nil, syscall.ENOENT
		}
		n.f.cnt.hit("orphan")
		c := *n.meta
		c.gone = true
		return &c, 0
	}
	m, e := n.f.lookup(n.path())
	if e == 0 {
		m, e = n.f.view(n.path(), m)
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	// The entry is this inode only if it has this inode's number. A file created here keeps its
	// first (temporary) number after its upload, through the alias map, so ino(m) covers it too.
	if e == 0 && n.f.ino(m) == ino {
		n.meta = m
		return m, 0
	}
	if (e == 0 || e == syscall.ENOENT) && n.meta != nil {
		n.f.cnt.hit("replaced")
		c := *n.meta
		c.gone = true
		return &c, 0
	}
	return m, e
}

func (n *node) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	defer n.f.cnt.lat("lookup", time.Now())
	if len(name) > nameMax {
		return nil, syscall.ENAMETOOLONG
	}
	p := join(n.path(), name)
	m, e := n.f.lookup(p)
	if e == 0 {
		m, e = n.f.view(p, m)
	}
	if e != 0 {
		return nil, e
	}
	// A file open for writing here is newer than the drive's copy: report the local size, or the
	// kernel would cut reads short at the old size (git index-pack reads a pack while writing it).
	if ch := n.GetChild(name); ch != nil {
		if cn, ok := ch.Operations().(*node); ok {
			cn.mu.Lock()
			if cn.stage != nil {
				m = cn.localMeta()
			}
			cn.mu.Unlock()
		}
	}
	return n.newChild(ctx, m, out), 0
}

func (n *node) Getattr(ctx context.Context, fh fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	defer n.f.cnt.lat("getattr", time.Now())
	if n.IsRoot() {
		n.f.fill(&Meta{ID: 0, Kind: "d", Mode: 0o755}, &out.Attr)
		out.Ino = 1
		return 0
	}
	n.mu.Lock()
	if n.stage != nil {
		m := n.localMeta()
		n.mu.Unlock()
		n.f.fill(m, &out.Attr)
		out.Ino = n.StableAttr().Ino
		return 0
	}
	n.mu.Unlock()
	m, e := n.current()
	if e != 0 {
		return e
	}
	n.f.fill(m, &out.Attr)
	out.Ino = n.StableAttr().Ino
	n.mu.Lock()
	n.seen(m)
	n.mu.Unlock()
	return 0
}

// seen notes the content version reported for this inode. Call with n.mu held.
func (n *node) seen(m *Meta) {
	if m.Kind != "f" {
		return
	}
	k := contentKey(m)
	// Only a change made elsewhere counts: content saved here goes through the journal ("j" keys),
	// and the kernel already has its size. Opens of such files keep the page cache, which mmap needs.
	if n.lastKey != "" && n.lastKey != k && n.lastKey[0] != 'j' && k[0] != 'j' {
		n.changedAt = time.Now()
	}
	n.lastKey = k
}

// localMeta describes a file that is open for writing. Call with n.mu held.
func (n *node) localMeta() *Meta {
	m, _ := n.f.lookup(n.path())
	c := Meta{Kind: "f", Mode: 0o644, Mtime: time.Now().UnixMilli()}
	if m != nil {
		c = *m
	}
	if st, err := n.stage.Stat(); err == nil {
		c.Size = st.Size()
		if n.dirty {
			c.Mtime = st.ModTime().UnixMilli()
			c.Ctime = max(c.Ctime, c.Mtime)
		}
	}
	if n.pendMode != nil {
		c.Mode = *n.pendMode
	}
	if n.pendMtime != nil {
		c.Mtime = *n.pendMtime
	}
	c.Ctime = max(c.Ctime, n.pendCtime)
	c.gone = n.unlinked
	return &c
}

func (n *node) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	defer n.f.cnt.lat("readdir", time.Now())
	ents, e := n.f.listing(n.path())
	if e != 0 {
		return nil, e
	}
	dir := n.path()
	n.f.mu.Lock()
	n.f.rdSeen[dir] = true
	parentRead := dir != "/" && n.f.rdSeen[parentOf(dir)]
	covered := n.f.coveredLocked(dir)
	out := make([]fuse.DirEntry, 0, len(ents))
	var sub []string
	var links []int
	for name, m := range ents {
		if m.Kind == "l" && !n.f.allLinks {
			links = append(links, len(out))
		}
		out = append(out, fuse.DirEntry{Name: name, Mode: typeBits(m.Kind), Ino: n.f.ino(m)})
		if m.Kind == "d" {
			if d := n.f.dirs[join(dir, name)]; d == nil {
				sub = append(sub, join(dir, name))
			}
		}
	}
	n.f.mu.Unlock()
	for _, i := range links {
		p := join(dir, out[i].Name)
		if m, e := n.f.lookup(p); e == 0 {
			if v, e := n.f.view(p, m); e == 0 {
				out[i].Mode = typeBits(v.Kind)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	if n.f.live.Load() {
		// A program that reads a folder and then one of its subfolders is walking the tree (grep -r,
		// find): fetch the listing of the whole tree under the parent in a few large requests.
		if parentRead && !covered && n.f.treeMax > 0 {
			go n.f.fetchTree(parentOf(dir))
			covered = true
		}
		// Content read-ahead starts only once a program reads a file here (or in the parent it is
		// walking): a plain ls, or a file watcher re-listing a folder, fetches listings, not content.
		if n.f.readHere(dir) || (dir != "/" && n.f.readHere(parentOf(dir))) {
			n.f.pfLast.Store(dir)
			go n.f.prefetchFrom(dir)
		}
	}
	if covered {
		sub = nil
	}
	// Listing read-ahead: a program that reads a folder's entries usually walks into its
	// subfolders next (grep -r, find, git status), so load their listings in the background.
	if len(sub) > 0 && n.f.live.Load() {
		go func() {
			sem := make(chan struct{}, 8)
			var wg sync.WaitGroup
			for _, p := range sub {
				wg.Add(1)
				sem <- struct{}{}
				go func(p string) {
					defer wg.Done()
					defer func() { <-sem }()
					n.f.listing(p)
					n.f.cnt.misc("listPrefetch", 1)
				}(p)
			}
			wg.Wait()
		}()
	}
	return fs.NewListDirStream(out), 0
}

// Mkdir answers from the local listing and sends the folder to the drive in the next batch without
// waiting: the folder is on the drive one round trip later, and in the same transaction as (or
// before) any file committed inside it, because a commit creates missing parent folders. A crash in
// that round trip can lose an empty folder, never a file whose close() returned. Without the change
// feed (no trusted listing) it waits for the drive as before.
func (n *node) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	defer n.f.cnt.lat("mkdir", time.Now())
	if len(name) > nameMax {
		return nil, syscall.ENAMETOOLONG
	}
	p := join(n.path(), name)
	md := mode & 0o7777
	var m *Meta
	if n.f.j != nil {
		if _, e := n.f.lookup(p); e == 0 {
			return nil, syscall.EEXIST
		} else if e != syscall.ENOENT {
			return nil, e
		}
		m = n.f.j.mkdir(p, md, callerPid(ctx))
		n.f.setEntry(p, m)
	} else if n.f.live.Load() {
		if _, e := n.f.lookup(p); e == 0 {
			return nil, syscall.EEXIST
		} else if e != syscall.ENOENT {
			return nil, e
		}
		m = &Meta{Path: p, Kind: "d", Mode: md, Mtime: time.Now().UnixMilli(), Version: 1, tmpIno: newIno()}
		tmp := m
		n.f.setEntry(p, m)
		n.f.batch.add(&bItem{hdr: map[string]any{"op": "mkdir", "path": p, "mode": md, "ino": tmp.tmpIno}, after: func(r *Meta, err error) {
			if err != nil {
				log.Printf("mkdir %s: %v", p, err)
				n.f.mu.Lock()
				n.f.gen++
				n.f.dropDir(parentOf(p), false)
				n.f.mu.Unlock()
				return
			}
			n.f.alias.Store(r.ID, tmp.tmpIno)
			n.f.local(parentOf(p), func(e map[string]*Meta) {
				// touchDir may have replaced the entry with a copy (new mtime): match by inode.
				if x := e[baseOf(p)]; x != nil && x.ID == 0 && x.tmpIno == tmp.tmpIno {
					e[baseOf(p)] = r
				}
			})
		}})
	} else {
		var err error
		m, err = n.f.batch.do(map[string]any{"op": "mkdir", "path": p, "mode": md}, nil)
		if err != nil {
			return nil, toErrno(err)
		}
		n.f.setEntry(p, m)
	}
	n.f.touchDir(n.path())
	if n.f.live.Load() {
		n.f.mu.Lock()
		if n.f.dirs[p] == nil {
			n.f.dirs[p] = &dirState{entries: map[string]*Meta{}}
		}
		n.f.mu.Unlock()
	}
	return n.newChild(ctx, m, out), 0
}

func (n *node) Rmdir(ctx context.Context, name string) syscall.Errno {
	defer n.f.cnt.lat("rmdir", time.Now())
	p := join(n.path(), name)
	if n.f.j.hasUnder(p) {
		return syscall.ENOTEMPTY
	}
	if n.f.j != nil {
		m, e := n.f.lookup(p)
		if e != 0 {
			return e
		}
		if m.Kind != "d" {
			return syscall.ENOTDIR
		}
		ents, e := n.f.listing(p)
		if e != 0 {
			return e
		}
		n.f.mu.Lock()
		k := len(ents)
		n.f.mu.Unlock()
		if k > 0 {
			return syscall.ENOTEMPTY
		}
		if !n.f.j.rmdirLocal(p) {
			n.f.j.rmdir(p)
		}
		n.f.delEntry(p)
		n.f.touchDir(n.path())
		n.f.mu.Lock()
		delete(n.f.dirs, p)
		n.f.mu.Unlock()
		return 0
	}
	n.f.batch.drainDirs()
	if _, err := n.f.api.meta("POST", "rmdir", url.Values{"path": {p}}, nil); err != nil {
		return toErrno(err)
	}
	n.f.delEntry(p)
	n.f.touchDir(n.path())
	n.f.mu.Lock()
	delete(n.f.dirs, p)
	n.f.mu.Unlock()
	return 0
}

func (n *node) Unlink(ctx context.Context, name string) syscall.Errno {
	defer n.f.cnt.lat("unlink", time.Now())
	p := join(n.path(), name)
	if n.f.j != nil && !isLock(p) {
		// The delete is journaled: a file that exists only in the journal never reaches the drive,
		// and the drive's delete follows any upload of the file still pending.
		m, e := n.f.lookup(p)
		if e != 0 {
			return e
		}
		if m.Kind == "d" {
			return syscall.EISDIR
		}
		if ch := n.GetChild(name); ch != nil {
			if cn, ok := ch.Operations().(*node); ok {
				cn.mu.Lock()
				cn.unlinked = true
				cn.mu.Unlock()
			}
		}
		if m.ID != 0 || m.pr != nil {
			if err := n.f.j.unlink(p, callerPid(ctx)); err != nil {
				return syscall.EIO
			}
		}
		n.f.delEntry(p)
		n.f.touchDir(n.path())
		return 0
	}
	// A pending upload of the file is dropped (waited for, if it is being sent). If the file was only
	// in the journal, the delete never reaches the drive.
	localOnly := n.f.j.cancel(p)
	m, e := n.f.lookup(p)
	if e == syscall.ENOENT && localOnly {
		m, e = &Meta{}, 0
	}
	if e != 0 {
		return e
	}
	if ch := n.GetChild(name); ch != nil {
		if cn, ok := ch.Operations().(*node); ok {
			cn.mu.Lock()
			cn.unlinked = true
			cn.mu.Unlock()
		}
	}
	if m.ID != 0 {
		if _, err := n.f.api.meta("POST", "rm", url.Values{"path": {p}}, nil); err != nil {
			return toErrno(err)
		}
	}
	n.f.delEntry(p)
	n.f.touchDir(n.path())
	return 0
}

func (n *node) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	defer n.f.cnt.lat("rename", time.Now())
	n.f.batch.drainDirs()
	from := join(n.path(), name)
	to := join("/"+newParent.EmbeddedInode().Path(nil), newName)
	if flags&2 != 0 { // RENAME_EXCHANGE
		return syscall.ENOTSUP
	}
	if len(newName) > nameMax {
		return syscall.ENAMETOOLONG
	}
	if flags&1 != 0 { // RENAME_NOREPLACE
		if _, e := n.f.lookup(to); e == 0 {
			return syscall.EEXIST
		}
	}
	src, e := n.f.lookup(from)
	if e != 0 {
		return e
	}
	if src.Kind != "d" {
		if dm, e := n.f.lookup(to); e == 0 && dm.Kind == "d" {
			return syscall.EISDIR
		}
	}
	if src.pr != nil && n.f.j != nil {
		// A file only in the journal: the pending upload goes to the new name.
		var dstBase int64
		if dm, e := n.f.lookup(to); e == 0 && dm.pr == nil && dm.ID != 0 {
			dstBase = dm.Version
		}
		moved, err := n.f.j.moveLocal(from, to, dstBase)
		if err != nil {
			return syscall.EIO
		}
		if moved {
			nm, _, _ := n.f.j.pending(to)
			n.f.delEntry(from)
			n.f.setEntry(to, nm)
			n.f.touchDir(parentOf(from))
			n.f.touchDir(parentOf(to))
			return 0
		}
	}
	if n.f.j != nil && src.Kind != "d" && !isLock(to) && !(src.ID == 0 && src.pr == nil) {
		// The rename is journaled: the drive's rename follows the pending changes of both names.
		// A lock file renamed into place (git's refs and index) also waits there for everything
		// journaled before it, so another computer never sees a ref or index ahead of the files it
		// names; until then the lock stays held on the drive.
		bar := isLock(from) && n.f.lockBarrier && !n.f.symref(from, to, src)
		nm, err := n.f.j.rename(from, to, src, bar, callerPid(ctx))
		if err != nil {
			return syscall.EIO
		}
		n.f.delEntry(from)
		n.f.setEntry(to, nm)
		n.f.touchDir(parentOf(from))
		n.f.touchDir(parentOf(to))
		return 0
	}
	if isLock(from) && n.f.lockBarrier {
		n.f.j.waitDeps(from, to)
	}
	if n.f.j != nil {
		// Otherwise (a folder, or a rename onto a lock file) the rename goes to the drive after the
		// uploads it depends on, and a pending upload to the destination is dropped, as the rename
		// replaces it.
		for c := parentOf(to); c != "/"; c = parentOf(c) {
			n.f.j.waitPath(c) // a folder made here must be on the drive first
		}
		if src.Kind == "d" {
			n.f.j.waitUnder(from)
			n.f.j.waitUnder(to)
		} else {
			n.f.j.waitPath(from)
		}
		n.f.j.cancel(to)
		if src, e = n.f.lookup(from); e != 0 {
			return e
		}
	}
	if src.ID == 0 && src.Kind != "d" {
		// Created here and still open: it is not on the drive yet, so the rename is local and the
		// upload at close goes to the new name.
		n.f.delEntry(from)
		n.f.setEntry(to, src)
		n.f.touchDir(parentOf(from))
		n.f.touchDir(parentOf(to))
		return 0
	}
	m, err := n.f.api.meta("POST", "mv", url.Values{"path": {from}, "to": {to}}, nil)
	if err != nil {
		return toErrno(err)
	}
	n.f.delEntry(from)
	m.Data = nil
	n.f.setEntry(to, m)
	n.f.touchDir(parentOf(from))
	n.f.touchDir(parentOf(to))
	if src.Kind == "d" {
		n.f.mu.Lock()
		moved := map[string]*dirState{}
		for k, d := range n.f.dirs {
			if k == from || strings.HasPrefix(k, from+"/") {
				moved[to+k[len(from):]] = d
				delete(n.f.dirs, k)
			}
		}
		for k := range n.f.dirs {
			if k == to || strings.HasPrefix(k, to+"/") {
				delete(n.f.dirs, k)
			}
		}
		for k, d := range moved {
			n.f.dirs[k] = d
		}
		n.f.mu.Unlock()
	}
	return 0
}

// symref reports a git HEAD-like file being renamed into place as a symbolic ref ("ref: refs/...").
// It names a ref, not objects, so like config it needs no barrier: git clone rewrites HEAD between
// fetching the pack and checking out, and the next HEAD.lock would otherwise wait for the whole pack
// to upload before the checkout could start.
func (f *FS) symref(from, to string, src *Meta) bool {
	if !strings.HasSuffix(baseOf(to), "HEAD") || gitRepo(from) == "" || src.Size < 5 || src.Size > 4096 {
		return false
	}
	b := make([]byte, 5)
	k, err := f.readContent(from, src, b, 0, false)
	return err == nil && k == 5 && string(b) == "ref: "
}

func (n *node) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	defer n.f.cnt.lat("symlink", time.Now())
	if len(name) > nameMax {
		return nil, syscall.ENAMETOOLONG
	}
	p := join(n.path(), name)
	var m *Meta
	if n.f.j != nil {
		if _, e := n.f.lookup(p); e == 0 {
			return nil, syscall.EEXIST
		} else if e != syscall.ENOENT {
			return nil, e
		}
		m = n.f.j.symlink(p, target)
	} else {
		var err error
		m, err = n.f.api.meta("POST", "symlink", url.Values{"path": {p}, "target": {target}}, nil)
		if err != nil {
			return nil, toErrno(err)
		}
		m.Data = []byte(target)
	}
	n.f.setEntry(p, m)
	n.f.touchDir(n.path())
	return n.newChild(ctx, m, out), 0
}

// Mknod makes a fifo, socket or device node. The drive keeps only the entry; opening a fifo or
// device is handled by the kernel of the computer that opens it.
func (n *node) Mknod(ctx context.Context, name string, mode uint32, dev uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if len(name) > nameMax {
		return nil, syscall.ENAMETOOLONG
	}
	kind := map[uint32]string{syscall.S_IFIFO: "p", syscall.S_IFSOCK: "s", syscall.S_IFCHR: "c", syscall.S_IFBLK: "b"}[mode&syscall.S_IFMT]
	if kind == "" {
		return nil, syscall.EINVAL
	}
	if (kind == "c" || kind == "b") && !n.f.allowDev {
		return nil, syscall.EPERM
	}
	// The drive's mknod needs the parent folder to exist there (a folded mkdir may still be queued).
	n.f.batch.drainDirs()
	p := join(n.path(), name)
	n.f.j.waitPath(p)
	for c := n.path(); c != "/"; c = parentOf(c) {
		n.f.j.waitPath(c)
	}
	m, err := n.f.api.meta("POST", "mknod", url.Values{"path": {p}, "kind": {kind}, "mode": {strconv.Itoa(int(mode & 0o7777))},
		"rdev": {strconv.FormatUint(uint64(dev), 10)}}, nil)
	if err != nil {
		return nil, toErrno(err)
	}
	n.f.setEntry(p, m)
	n.f.touchDir(n.path())
	return n.newChild(ctx, m, out), 0
}

func (n *node) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	defer n.f.cnt.lat("readlink", time.Now())
	p := n.path()
	m, e := n.f.lookup(p)
	if e != 0 {
		return nil, e
	}
	if n.linkFile() {
		return nil, syscall.EINVAL
	}
	if m.Data != nil {
		n.f.cnt.hit("readlink")
		return m.Data, 0
	}
	b, _, err := n.f.api.call("GET", "read", url.Values{"path": {p}}, nil)
	if err != nil {
		return nil, toErrno(err)
	}
	n.f.local(parentOf(p), func(e map[string]*Meta) {
		if x := e[baseOf(p)]; x != nil {
			x.Data = b
		}
	})
	return b, 0
}

// usageCache holds the drive's storage numbers for Statfs, which must never wait on the network. A
// refresh runs in the background, at most one at a time and at most once per usageTTL, because each
// usage call counts as one operation against the monthly limit.
type usageCache struct {
	mu           sync.Mutex
	used, limit  uint64
	have, denied bool
	busy         bool
	next         time.Time
}

const usageTTL = time.Minute

// get returns the last known numbers and starts a refresh when they are old. A key that is refused
// (an older Worker answers 403 or 404) is not asked again.
func (c *usageCache) get(fetch func() (used, limit uint64, err error)) (used, limit uint64, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.busy && !c.denied && !time.Now().Before(c.next) {
		c.busy = true
		go func() {
			u, l, err := fetch()
			c.mu.Lock()
			defer c.mu.Unlock()
			c.busy, c.next = false, time.Now().Add(usageTTL)
			var ae *apiErr
			if errors.As(err, &ae) && (ae.status == 403 || ae.status == 404) {
				c.denied = true
			} else if err == nil {
				c.used, c.limit, c.have = u, l, true
			}
		}()
	}
	return c.used, c.limit, c.have
}

// fetchUsage reads the drive's stored bytes and its plan's storage limit (GET /api/size, which any key
// that can read the drive may call). An older Worker answers 404 or 403, which the cache treats as unknown.
func (a *API) fetchUsage() (used, limit uint64, err error) {
	req, err := http.NewRequest("GET", a.base+"/api/size", nil)
	if err != nil {
		return 0, 0, err
	}
	setAuth(req.Header, a.key)
	res, err := a.hc.Do(req)
	if err != nil {
		return 0, 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return 0, 0, &apiErr{status: res.StatusCode}
	}
	var u struct {
		StorageBytes float64 `json:"storageBytes"`
		StorageLimit float64 `json:"storageLimit"`
	}
	if err = json.NewDecoder(res.Body).Decode(&u); err != nil {
		return 0, 0, err
	}
	return uint64(u.StorageBytes), uint64(u.StorageLimit), nil
}

// statfsBlocks converts the drive's bytes to 4096-byte blocks. Before the numbers are known, or when
// the key may not read them, the size is not known, so the drive reports 1 PiB with nothing used: a
// size too big to be mistaken for a plan limit, which keeps programs that check for free space working.
func statfsBlocks(used, limit uint64, ok bool) (total, free uint64) {
	if !ok || limit == 0 {
		return 1 << 38, 1 << 38
	}
	if used > limit {
		used = limit
	}
	return limit / 4096, (limit - used) / 4096
}

func (n *node) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	out.Bsize, out.Frsize = 4096, 4096
	used, limit, ok := n.f.usage.get(n.f.api.fetchUsage)
	out.Blocks, out.Bfree = statfsBlocks(used, limit, ok)
	out.Bavail = out.Bfree
	out.Files, out.Ffree = 1<<30, 1<<29
	out.NameLen = 255
	return 0
}

// openStage makes the local copy used while the file is open for writing. Call with n.mu held.
func (n *node) openStage(trunc bool) syscall.Errno {
	if n.stage != nil {
		n.refs++
		if trunc {
			n.stage.Truncate(0)
			n.dirty = true
		}
		return 0
	}
	st := newStage(n.f.stage)
	if !trunc && !n.created {
		p := n.path()
		var m *Meta
		var e syscall.Errno
		if p == "/" && n.meta != nil { // no name left (deleted while open): its last known content
			m = n.meta
		} else {
			m, e = n.f.lookup(p)
		}
		if e != 0 {
			st.Close()
			return e
		}
		buf := make([]byte, 1<<20)
		for off := int64(0); off < m.Size; {
			k, err := n.f.readContent(p, m, buf, off, true)
			if err != nil || k == 0 {
				st.Close()
				return syscall.EIO
			}
			if _, err := st.WriteAt(buf[:k], off); err != nil {
				st.Close()
				return syscall.EIO
			}
			off += int64(k)
		}
	}
	n.stage = st
	n.refs = 1
	n.base = 0
	if p := n.path(); p != "/" && !n.created {
		// The version this save starts from, for the conflict check when it is uploaded.
		if m, e := n.f.lookup(p); e == 0 && m.pr == nil && m.Kind == "f" {
			n.base = m.Version
		}
	}
	if trunc {
		n.dirty = true
	}
	return 0
}

func (n *node) closeStage() {
	if n.stage != nil {
		n.stage.Close()
		n.stage = nil
	}
	n.refs = 0
}

func (n *node) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	defer n.f.cnt.lat("create", time.Now())
	if len(name) > nameMax {
		return nil, nil, 0, syscall.ENAMETOOLONG
	}
	p := join(n.path(), name)
	if existing, e := n.f.lookup(p); e == 0 {
		if flags&syscall.O_EXCL != 0 {
			return nil, nil, 0, syscall.EEXIST
		}
		ch := n.newChild(ctx, existing, out)
		cn := ch.Operations().(*node)
		cn.mu.Lock()
		e := cn.openStage(flags&syscall.O_TRUNC != 0)
		cn.mu.Unlock()
		if e != 0 {
			return nil, nil, 0, e
		}
		return ch, &handle{write: true}, 0, 0
	}
	var m *Meta
	created := false
	if flags&syscall.O_EXCL != 0 && strings.HasSuffix(name, ".lock") {
		// Exclusive create of a lock file is checked on the drive right away, so two computers
		// can't both hold it (git relies on this for index.lock). Other exclusive creates are
		// checked at the first upload, because the kernel holds the folder lock during create and
		// a drive round trip there serializes every create in that folder.
		// The last holder's rename on this computer may still be waiting for its barrier: the lock is
		// free only once the drive has it.
		t0 := time.Now()
		n.f.j.waitPath(p)
		for c := n.path(); c != "/"; c = parentOf(c) {
			n.f.j.waitPath(c)
		}
		if d := time.Since(t0); d > 500*time.Millisecond {
			log.Printf("lock %s waited %v for earlier changes to reach the drive", p, d.Round(time.Millisecond))
		}
		n.f.cnt.misc("ms_lockWait", time.Since(t0).Milliseconds())
		var err error
		m, err = n.f.api.meta("PUT", "write", url.Values{"path": {p}, "ifVersion": {"0"}, "mode": {strconv.Itoa(int(mode & 0o7777))}}, []byte{})
		if err != nil {
			return nil, nil, 0, toErrno(err)
		}
	} else {
		m = &Meta{Kind: "f", Mode: mode & 0o7777, Mtime: time.Now().UnixMilli(), tmpIno: newIno()}
		created = true
	}
	n.f.setEntry(p, m)
	n.f.touchDir(n.path())
	ch := n.newChild(ctx, m, out)
	cn := ch.Operations().(*node)
	cn.mu.Lock()
	cn.created = created
	// With write-back, an exclusive create's first upload waits for the drive so O_EXCL keeps its
	// meaning across computers, unless -excl-async: then it is journaled like any save, and a file someone else created meanwhile is
	// a conflict (last save wins). git checkout and cp create every file this way.
	cn.excl = created && flags&syscall.O_EXCL != 0 && !(n.f.exclAsync && n.f.j != nil)
	e := cn.openStage(true)
	cn.dirty = created
	if created {
		md := mode & 0o7777
		cn.pendMode = &md
	}
	cn.mu.Unlock()
	if e != 0 {
		return nil, nil, 0, e
	}
	return ch, &handle{write: true}, 0, 0
}

func (n *node) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	defer n.f.cnt.lat("open", time.Now())
	acc := flags & syscall.O_ACCMODE
	if acc == syscall.O_WRONLY || acc == syscall.O_RDWR {
		if n.linkFile() {
			return nil, 0, syscall.EACCES
		}
		n.mu.Lock()
		e := n.openStage(flags&syscall.O_TRUNC != 0)
		n.mu.Unlock()
		if e != 0 {
			return nil, 0, e
		}
		return &handle{write: true}, 0, 0
	}
	m, e := n.current()
	if e != 0 {
		return nil, 0, e
	}
	changedWindow := 2*n.f.ttl + time.Second
	var ff uint32
	n.mu.Lock()
	if n.lastVer == m.Version && m.Version != 0 {
		ff = fuse.FOPEN_KEEP_CACHE
	}
	n.seen(m)
	if time.Since(n.changedAt) < changedWindow {
		// The content of this inode changed moments ago (a save elsewhere committed in place).
		// The kernel may still hold the old size for up to the attribute timeout, even after the
		// change notice (a getattr answered just before the change can land after it), and
		// reading through the page cache would cut the new content at the old size. So for a
		// while, opens read straight from the mount, exactly the version they opened.
		ff = fuse.FOPEN_DIRECT_IO
		n.f.cnt.hit("directOpen")
	}
	n.lastVer = m.Version
	n.mu.Unlock()
	return &handle{m: m}, ff, 0
}

func (n *node) Read(ctx context.Context, fh fs.FileHandle, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	n.mu.Lock()
	if n.stage != nil {
		k, err := n.stage.ReadAt(dest, off)
		n.mu.Unlock()
		if err != nil && err != io.EOF {
			return nil, syscall.EIO
		}
		return fuse.ReadResultData(dest[:k]), 0
	}
	n.mu.Unlock()
	h, _ := fh.(*handle)
	if h == nil || h.m == nil {
		return nil, syscall.EBADF
	}
	if h.m.linkFile {
		if off >= int64(len(h.m.Data)) {
			return fuse.ReadResultData(nil), 0
		}
		return fuse.ReadResultData(h.m.Data[off:min(int64(len(h.m.Data)), off+int64(len(dest)))]), 0
	}
	seq := off == 0 || off == h.lastEnd
	p := n.path()
	if n.f.nfs {
		// Over NFS, Finder's previews and Quick Look read parts of every file shown (some read whole
		// files), and the server can't tell which program reads. So there is no folder read-ahead,
		// and read-ahead in a file starts only once it has been read in order past its first chunks.
		seq = off >= cdcMax && off == h.lastEnd
	} else if off == 0 {
		n.f.noteRead(p)
	}
	k, err := n.f.readContent(p, h.m, dest, off, seq)
	if err != nil {
		log.Printf("read %s: %v", p, err)
		return nil, syscall.EIO
	}
	h.lastEnd = off + int64(k)
	return fuse.ReadResultData(dest[:k]), 0
}

// callerPid is the process that made a request (0 when unknown).
func callerPid(ctx context.Context) uint32 {
	if c, ok := fuse.FromContext(ctx); ok {
		return c.Pid
	}
	return 0
}

func (n *node) Write(ctx context.Context, fh fs.FileHandle, data []byte, off int64) (uint32, syscall.Errno) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.stage == nil {
		return 0, syscall.EBADF
	}
	if off+int64(len(data)) > maxFileSize {
		return 0, syscall.EFBIG
	}
	k, err := n.stage.WriteAt(data, off)
	if err != nil {
		return uint32(k), syscall.EIO
	}
	n.dirty = true
	n.wpid = callerPid(ctx)
	return uint32(k), 0
}

// upload sends the local copy to the drive. Call with n.mu held.
func (n *node) upload() syscall.Errno {
	if !n.dirty || n.stage == nil {
		return 0
	}
	if n.unlinked {
		n.dirty = false
		return 0
	}
	p := n.path()
	if strings.HasPrefix(n.Path(nil), ".go-fuse") || p == "/" {
		n.dirty = false
		return 0
	}
	st, err := n.stage.Stat()
	if err != nil {
		return syscall.EIO
	}
	size := st.Size()
	hdr := map[string]any{"op": "commit", "path": p}
	if n.pendMode != nil {
		hdr["mode"] = *n.pendMode
	}
	if n.pendMtime != nil {
		hdr["mtime"] = *n.pendMtime
	}
	if n.excl {
		hdr["ifVersion"] = 0
	}
	if ino := n.StableAttr().Ino; n.created && ino >= tmpInoStart {
		hdr["ino"] = ino
	}
	hdr["ctime"] = max(st.ModTime().UnixMilli(), n.pendCtime)
	if size > inlineMax {
		n.f.api.urgent.Add(1)
		defer n.f.endUrgent()
	}
	wasCreated := n.created
	var m *Meta
	if size <= inlineMax {
		b := make([]byte, size)
		if _, err := n.stage.ReadAt(b, 0); err != nil && err != io.EOF {
			return syscall.EIO
		}
		hdr["f"] = map[string]any{"len": len(b)}
		m, err = n.f.batch.do(hdr, b)
		if err != nil {
			return toErrno(err)
		}
		h := sha256.Sum256(b)
		n.f.cache.put("i_"+hex.EncodeToString(h[:]), b)
	} else {
		m, err = n.f.uploadChunked(p, hdr, n.stage, size, true)
		if err != nil {
			log.Printf("upload %s: %v", p, err)
			return toErrno(err)
		}
	}
	n.f.setEntry(p, m)
	n.dirty, n.created, n.excl, n.pendMode, n.pendMtime, n.pendCtime = false, false, false, nil, nil, 0
	n.lastVer = m.Version
	if ino := n.StableAttr().Ino; wasCreated && ino >= tmpInoStart {
		// Keep the inode number the kernel already has for this file for as long as this mount
		// runs. Giving it the drive's number here made the kernel look the name up again, so a
		// program that opened the file again while still holding it open (SQLite does) got a
		// second inode with its own copy of the file, and one copy's writes were lost.
		n.f.alias.Store(m.ID, ino)
		n.meta = m
	}
	// The kernel may hold attributes from while the file was being written (a size from the
	// middle of a write); drop them so the next stat or open sees what the drive has.
	n.NotifyContent(-1, 0)
	return 0
}

// uploadChunked stores a big file: it splits the local copy into content-defined chunks, asks the
// drive to commit the new chunk list, uploads only the chunks the drive reports missing, and
// commits again. A file with one chunk is uploaded straight away (the probe would cost a request).
// endUrgent ends an upload someone waited for and lets background uploads go on.
func (f *FS) endUrgent() {
	if f.api.urgent.Add(-1) == 0 {
		f.batch.mu.Lock()
		f.batch.kick()
		f.batch.mu.Unlock()
	}
}

// uploadChunked uploads a big file's missing chunks and commits it. Unless urgent (a program waits
// for it), each chunk waits while an urgent upload runs.
func (f *FS) uploadChunked(p string, hdr map[string]any, r io.ReaderAt, size int64, urgent bool) (*Meta, error) {
	t0 := time.Now()
	g := &gear
	if c := f.api.crypt.Load(); c != nil {
		g = &c.gear
	}
	pieces, err := cdcSplitG(r, size, g)
	if err != nil {
		return nil, err
	}
	f.cnt.misc("ms_chunking", time.Since(t0).Milliseconds())
	list := make([]Chunk, len(pieces))
	byKey := map[string]cdcPiece{}
	prefix := f.api.chunkPrefix()
	for i, pc := range pieces {
		list[i] = Chunk{prefix + "/c/" + pc.Hash, pc.Len}
		byKey[list[i].Key] = pc
	}
	hdr["f"] = map[string]any{"size": size, "chunks": list}
	var missing []string
	if len(pieces) == 1 {
		missing = []string{list[0].Key}
	} else {
		m, err := f.batch.do(hdr, nil)
		var ae *apiErr
		if err == nil {
			return m, nil
		} else if !errors.As(err, &ae) || ae.errno != "EMISSING" {
			return nil, err
		}
		missing = ae.missing
	}
	f.cnt.misc("chunksInFile", int64(len(pieces)))
	errs := make([]error, len(missing))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for i, k := range missing {
		pc, ok := byKey[k]
		if !ok {
			return nil, fmt.Errorf("drive asked for unknown chunk %s", k)
		}
		wg.Add(1)
		go func(i int, k string, pc cdcPiece) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			if !urgent {
				f.api.holdBulk()
			}
			b := make([]byte, pc.Len)
			if _, err := r.ReadAt(b, pc.Off); err != nil && err != io.EOF {
				errs[i] = err
				return
			}
			if h := sha256.Sum256(b); hex.EncodeToString(h[:]) != pc.Hash {
				errs[i] = errors.New("file changed during upload")
				return
			}
			rb, _, err := f.api.call("PUT", "chunk", url.Values{}, b)
			if err != nil {
				errs[i] = err
				return
			}
			var res struct {
				Key    string `json:"key"`
				Stored bool   `json:"stored"`
			}
			json.Unmarshal(rb, &res)
			if res.Key != k {
				errs[i] = fmt.Errorf("drive stored chunk as %q, want %q", res.Key, k)
				return
			}
			f.cnt.misc("chunksUploaded", 1)
			f.cnt.misc("chunkBytesUp", pc.Len)
			if res.Stored {
				f.cnt.misc("chunkBytesStored", pc.Len)
			}
			f.cache.put(chunkName(k), b)
		}(i, k, pc)
	}
	wg.Wait()
	for _, e := range errs {
		if e != nil {
			return nil, e
		}
	}
	return f.batch.do(hdr, nil)
}

// persist makes a written file's content safe: in the write-back journal, or on the drive for lock
// files, exclusive creates and when write-back is off. Call with n.mu held.
func (n *node) persist() syscall.Errno {
	if !n.dirty || n.stage == nil {
		return 0
	}
	if n.unlinked {
		n.dirty = false
		return 0
	}
	p := n.path()
	if strings.HasPrefix(n.Path(nil), ".go-fuse") || p == "/" {
		n.dirty = false
		return 0
	}
	if n.f.j == nil || n.excl || isLock(p) {
		n.f.j.waitPath(p) // an older pending save of this path must not land after this one
		return n.upload()
	}
	if e := n.f.j.write(n, p); e != 0 {
		return e
	}
	n.dirty, n.created, n.pendMode, n.pendMtime, n.pendCtime = false, false, nil, nil, 0
	n.NotifyContent(-1, 0)
	return 0
}

func (n *node) Flush(ctx context.Context, fh fs.FileHandle) syscall.Errno {
	defer n.f.cnt.lat("flush", time.Now())
	h, _ := fh.(*handle)
	if h == nil || !h.write {
		return 0
	}
	t0 := time.Now()
	n.mu.Lock()
	n.f.cnt.misc("us_flushLock", time.Since(t0).Microseconds())
	defer n.mu.Unlock()
	return n.persist()
}

// Fsync returns once the file's content and every change made before it are durable in the local
// journal, the guarantee a local disk gives; the upload follows in the background. A lock file
// waits for the drive (its content goes there before close returns anyway). An fsync of the mount
// root waits until the whole journal is uploaded, so `sync <mountpoint>` drains it.
func (n *node) Fsync(ctx context.Context, fh fs.FileHandle, flags uint32) syscall.Errno {
	defer n.f.cnt.lat("fsync", time.Now())
	if n.f.j == nil {
		n.f.batch.drainDirs()
		if n.StableAttr().Mode&syscall.S_IFMT != syscall.S_IFDIR {
			n.mu.Lock()
			defer n.mu.Unlock()
			return n.persist()
		}
		return 0
	}
	if n.IsRoot() {
		n.f.j.flush()
		n.f.j.waitUnder("/")
		return 0
	}
	if n.StableAttr().Mode&syscall.S_IFMT == syscall.S_IFDIR {
		if n.f.j.flush() != nil {
			return syscall.EIO
		}
		return 0
	}
	n.mu.Lock()
	e := n.persist()
	p := n.path()
	n.mu.Unlock()
	if e != 0 {
		return e
	}
	if isLock(p) {
		n.f.j.waitPath(p)
		return 0
	}
	if n.f.j.flush() != nil {
		return syscall.EIO
	}
	return 0
}

func (n *node) Release(ctx context.Context, fh fs.FileHandle) syscall.Errno {
	defer n.f.cnt.lat("release", time.Now())
	h, _ := fh.(*handle)
	if h == nil || !h.write {
		return 0
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.refs--
	if n.refs <= 0 {
		if e := n.persist(); e != 0 {
			log.Printf("release %s: upload failed: %v", n.path(), e)
		}
		n.closeStage()
	}
	return 0
}

func (n *node) Setattr(ctx context.Context, fh fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	defer n.f.cnt.lat("setattr", time.Now())
	p := n.path()
	if n.linkFile() {
		if in.Valid&^(fuse.FATTR_ATIME|fuse.FATTR_MTIME|fuse.FATTR_ATIME_NOW|fuse.FATTR_MTIME_NOW|fuse.FATTR_FH|fuse.FATTR_LOCKOWNER|fuse.FATTR_CTIME) != 0 {
			return syscall.EPERM
		}
		return n.Getattr(ctx, fh, out)
	}
	n.mu.Lock()
	size, hasSize := in.GetSize()
	mode, hasMode := in.GetMode()
	mt, hasMt := in.GetMTime()
	at, hasAt := in.GetATime()
	if hasSize && size > maxFileSize {
		n.mu.Unlock()
		return syscall.EFBIG
	}
	if hasSize {
		// A truncate changes ctime even when the size stays the same (an NFS client sends
		// SETATTR, so no kernel does it for us).
		n.pendCtime = time.Now().UnixMilli()
		if n.stage == nil {
			if e := n.openStage(size == 0); e != 0 {
				n.mu.Unlock()
				return e
			}
			n.stage.Truncate(int64(size))
			n.dirty = true
			e := n.persist()
			n.closeStage()
			if e != 0 {
				n.mu.Unlock()
				return e
			}
		} else {
			n.stage.Truncate(int64(size))
			n.dirty = true
		}
	}
	if hasMode || hasMt || hasAt {
		if n.stage != nil && n.dirty {
			n.pendCtime = time.Now().UnixMilli()
			if hasMode {
				md := mode & 0o7777
				n.pendMode = &md
			}
			if hasMt {
				ms := mt.UnixMilli()
				n.pendMtime = &ms
			}
		} else if !n.IsRoot() && n.f.j != nil && !isLock(p) {
			// Journaled: a queued save takes the change along, otherwise it follows the pending
			// changes of the file to the drive.
			cur, e := n.f.lookup(p)
			if e != 0 {
				n.mu.Unlock()
				return e
			}
			var mp *uint32
			var mtms, atms int64
			if hasMode {
				md := mode & 0o7777
				mp = &md
			}
			if hasMt {
				mtms = mt.UnixMilli()
			}
			if hasAt {
				atms = at.UnixMilli()
			}
			n.f.setEntry(p, n.f.j.attr(p, cur, mp, mtms, atms))
		} else if !n.IsRoot() {
			n.f.j.waitPath(p) // the attribute change must land after the pending content
			n.f.batch.drainDirs()
			q := url.Values{"path": {p}}
			if hasMode {
				q.Set("mode", strconv.Itoa(int(mode&0o7777)))
			}
			if hasMt {
				q.Set("mtime", strconv.FormatInt(mt.UnixMilli(), 10))
			}
			if hasAt {
				q.Set("atime", strconv.FormatInt(at.UnixMilli(), 10))
			}
			m, err := n.f.api.meta("POST", "attr", q, nil)
			if err != nil {
				n.mu.Unlock()
				return toErrno(err)
			}
			n.f.setEntry(p, m)
		}
	}
	n.mu.Unlock()
	return n.Getattr(ctx, fh, out)
}

func (n *node) Getxattr(ctx context.Context, attr string, dest []byte) (uint32, syscall.Errno) {
	return 0, syscall.ENODATA
}

// ---------- main ----------

// version is set at release build time with -ldflags "-X main.version=<v>".
var version = "dev"

func main() {
	mnt := flag.String("mount", "", "mount point")
	cacheDir := flag.String("cache", "/var/cache/remotessd", "cache directory")
	cacheMax := flag.Int64("cache-max", 20<<30, "content cache size in bytes")
	statsAddr := flag.String("stats", "", "local control endpoint (stats, status, sync): empty = the unix socket "+controlSock+" in the cache directory; host:port = TCP, which needs the token written to "+controlToken+" in the cache directory")
	drive := flag.String("drive", "main", "drive name")
	ttl := flag.Duration("ttl", time.Second, "kernel attribute and entry cache time")
	debug := flag.Bool("debug", false, "log every FUSE request")
	allowOther := flag.Bool("allow-other", false, "let other local users use the mount (permission bits are still checked)")
	symlinks := flag.String("symlinks", "inside", "inside: show links whose target stays inside the drive, or that were made with this key, as links, and any other as a read-only file holding its text; all: show every link as a link (only for a drive no one else writes to)")
	allowDev := flag.Bool("allow-devices", false, "let programs make device nodes on the drive (never usable on this computer: the mount is nodev)")
	otherPerms := flag.Bool("nfs-other-perms", false, "NFS: report group and other permission bits as stored (default: owner bits only)")
	batchMax := flag.Int("batch-inflight", 8, "most batch requests in flight")
	pfWorkers := flag.Int("prefetch", 16, "content read-ahead fetches in flight")
	treeMax := flag.Int("tree-max", 200000, "most entries one tree read-ahead fetches (0 = off)")
	pfBase := flag.Int64("prefetch-base", 32<<20, "read-ahead bytes allowed before any of it has been read")
	writeBack := flag.Bool("writeback", true, "close() returns once the file is in the local journal; uploads follow in the background")
	lockBarrier := flag.Bool("lock-barrier", true, "a rename of a *.lock file waits for everything journaled before it")
	exclAsync := flag.Bool("excl-async", true, "journal exclusive creates (other than *.lock) like other saves; false: they wait for the drive")
	closeFsync := flag.Bool("close-fsync", false, "close() waits for the fsync of its journal record (default: written at once, fsynced a moment later in the background)")
	drainWait := flag.Duration("drain-timeout", 2*time.Minute, "on unmount, how long to wait for pending uploads")
	status := flag.Bool("status", false, "print the status of the mount using -cache, and exit")
	syncNow := flag.Bool("sync", false, "wait (up to -drain-timeout) until the mount using -cache has uploaded everything, and exit")
	retryKept := flag.Bool("retry-refused", false, "save the files kept in <cache>/.remotessd-conflicts again by writing them back under -mount (the mount must be running), and exit")
	showVersion := flag.Bool("version", false, "print the version and exit")
	nfsMode := flag.Bool("nfs", runtime.GOOS == "darwin", "serve the drive over NFS on 127.0.0.1 and mount it with the system NFS client (the macOS route)")
	flag.Parse()
	if *symlinks != "inside" && *symlinks != "all" {
		log.Fatalf("-symlinks must be inside or all")
	}
	if *otherPerms {
		nfsPermMask = 0o7777
	}
	if *showVersion {
		fmt.Println("remotessd-mount", version)
		return
	}
	if *status || *syncNow {
		os.Exit(statusCmd(*cacheDir, *syncNow, *drainWait))
	}
	if *retryKept {
		if *mnt == "" {
			log.Fatal("-retry-refused needs -mount")
		}
		sent, failed := retryRefused(*cacheDir, *mnt)
		fmt.Printf("sent %d kept files again, %d could not be sent\n", sent, failed)
		if failed > 0 {
			os.Exit(1)
		}
		return
	}
	base, key := os.Getenv("DRIVE_URL"), os.Getenv("DRIVE_KEY")
	if *mnt == "" || base == "" || key == "" {
		log.Fatal("need -mount and DRIVE_URL, DRIVE_KEY in the environment")
	}
	// The cache must hold at least the chunks being read plus the read-ahead window; a smaller one
	// evicts each chunk as it arrives and every read goes to the drive.
	if minCache := int64(readAhead+2) * cdcMax; *cacheMax < minCache {
		log.Printf("-cache-max %d is below the minimum; using %d", *cacheMax, minCache)
		*cacheMax = minCache
	}
	cnt := &Counters{Net: map[string]int64{}, Hit: map[string]int64{}, Misc: map[string]int64{}, Lat: map[string]*latStat{}}
	// Short connect and answer timeouts, so a dead network is noticed in seconds, not minutes.
	tr := &http.Transport{ForceAttemptHTTP2: true, MaxIdleConnsPerHost: 64, IdleConnTimeout: 90 * time.Second,
		DialContext:         (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 15 * time.Second}).DialContext,
		TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 20 * time.Second,
		// A dead HTTP/2 connection would otherwise hold every request until its timeout.
		HTTP2: &http.HTTP2Config{SendPingTimeout: 10 * time.Second, PingTimeout: 5 * time.Second}}
	api := &API{base: strings.TrimRight(base, "/"), key: key, drive: *drive, cid: randHex(8),
		hc: &http.Client{Transport: tr, Timeout: 120 * time.Second}, sem: make(chan struct{}, 64), cnt: cnt}
	// An end-to-end encrypted drive needs this device's key file; a plain drive must not get one.
	var keyFile []byte
	// "-": the key file comes on stdin (the desktop app passes it from the system keychain that way).
	if kf := os.Getenv("DRIVE_E2EE_KEY_FILE"); kf != "" {
		var err error
		if kf == "-" {
			keyFile, err = io.ReadAll(io.LimitReader(os.Stdin, 4096))
		} else {
			keyFile, err = os.ReadFile(kf)
		}
		if err != nil {
			log.Fatalf("e2ee key file: %v", err)
		}
	}
	if err := api.loadE2EE(keyFile); err != nil {
		log.Fatal(err)
	}
	if api.crypt.Load() != nil {
		log.Printf("encrypted drive: names and contents are encrypted on this device")
	}
	// One mount per cache directory: a second client would wipe the first one's staging files and
	// keep its own idea of the cache size. The lock is released by the kernel when the process dies.
	os.MkdirAll(*cacheDir, 0o700)
	// The control socket, its token and the NFS session secret live here: only the owner may enter.
	os.Chmod(*cacheDir, 0o700)
	lk, err := os.OpenFile(filepath.Join(*cacheDir, "lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		log.Fatalf("cache directory %s: %v", *cacheDir, err)
	}
	if syscall.Flock(int(lk.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		other, _ := os.ReadFile(lk.Name())
		log.Fatalf("cache directory %s is already used by another remotessd-mount (pid %s); give each mount its own -cache directory", *cacheDir, strings.TrimSpace(string(other)))
	}
	lk.Truncate(0)
	lk.WriteAt([]byte(strconv.Itoa(os.Getpid())+"\n"), 0)
	// HTTP/1.1 with several connections for chunks: a 4 MB upload on the shared HTTP/2 connection
	// would delay every small request behind it.
	btr := &http.Transport{ForceAttemptHTTP2: false, TLSNextProto: map[string]func(string, *tls.Conn) http.RoundTripper{},
		MaxIdleConnsPerHost: 24, MaxConnsPerHost: 24, IdleConnTimeout: 90 * time.Second}
	api.bulk = &http.Client{Transport: btr, Timeout: 300 * time.Second}
	stage := filepath.Join(*cacheDir, "stage")
	os.RemoveAll(stage)
	os.MkdirAll(stage, 0o700)
	f := &FS{api: api, cnt: cnt, cache: newDiskCache(filepath.Join(*cacheDir, "content"), *cacheMax), stage: stage,
		uid: uint32(os.Getuid()), gid: uint32(os.Getgid()), dirs: map[string]*dirState{}, lastKnown: map[string]map[string]*Meta{},
		dirMiss: map[string]int{}, prefetched: map[string]bool{},
		batch: newBatcher(api, cnt, *batchMax), treeRoots: map[string]bool{}, rdSeen: map[string]bool{}, treeMax: *treeMax,
		pfq: newWorkQ(*pfWorkers), pfDone: map[string]bool{}, pfAll: map[string]bool{}, pfBase: *pfBase}
	f.root = &node{f: f}
	f.exclAsync, f.lockBarrier, f.ttl, f.nfs = *exclAsync, *lockBarrier, *ttl, *nfsMode
	f.allLinks, f.allowDev = *symlinks == "all", *allowDev
	if *writeBack {
		// Replays a journal left by the last run (crash or unmount with uploads pending) before
		// serving; its uploads continue in the background.
		if f.j, err = openJournal(f, *cacheDir); err != nil {
			log.Fatalf("journal: %v", err)
		}
		f.j.closeSync = *closeFsync
	}
	go f.watch()
	for i := 0; i < 50 && !f.live.Load(); i++ {
		time.Sleep(100 * time.Millisecond)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/stats", func(w http.ResponseWriter, r *http.Request) {
		s := cnt.snapshot(r.URL.Query().Get("reset") == "1")
		s["live"] = f.live.Load()
		f.mu.Lock()
		s["cachedDirs"] = len(f.dirs)
		s["prefetchIssued"], s["prefetchUsed"] = f.pfIssued.Load(), f.pfUsed.Load()
		f.mu.Unlock()
		json.NewEncoder(w).Encode(s)
	})
	if f.j != nil {
		mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) { json.NewEncoder(w).Encode(f.j.status()) })
		mux.HandleFunc("/sync", func(w http.ResponseWriter, r *http.Request) {
			d, err := time.ParseDuration(r.URL.Query().Get("timeout"))
			if err != nil {
				d = *drainWait
			}
			f.j.drain(d)
			json.NewEncoder(w).Encode(f.j.status())
		})
	}
	// Listen before writing status.json, so a TCP address with port 0 records the real port.
	if a, err := listenControl(*statsAddr, *cacheDir, mux); err != nil {
		log.Printf("control endpoint %q: %v", *statsAddr, err)
		*statsAddr = ""
	} else {
		*statsAddr = a
	}
	if f.j != nil {
		go f.j.writeStatus(filepath.Join(*cacheDir, "status.json"), func(s map[string]any) {
			s["stats"], s["mount"], s["pid"], s["live"] = *statsAddr, *mnt, os.Getpid(), f.live.Load()
		})
	}

	t := *ttl
	var unmount func() error
	var wait func()
	if *nfsMode {
		unmount, wait, err = serveNFS(f, *mnt, *cacheDir, *drive, t)
	} else {
		var srv *fuse.Server
		srv, err = fs.Mount(*mnt, f.root, &fs.Options{
			MountOptions: fuse.MountOptions{FsName: "remotessd:" + *drive, Name: "remotessd", MaxBackground: 64,
				MaxWrite: 1 << 20, MaxReadAhead: 1 << 20, Debug: *debug, AllowOther: *allowOther,
				// The kernel checks permission bits against the owner shown (the mounting user), so a
				// read-only file is read-only, as on a local disk.
				// nodev, nosuid: a device node or setuid file on the drive, which anyone who can write to
				// the drive could make, must not act as one here.
				Options:           []string{"default_permissions", "nodev", "nosuid"},
				ExtraCapabilities: fuse.CAP_ATOMIC_O_TRUNC, EnableSymlinkCaching: true, DisableSplice: true},
			EntryTimeout: &t, AttrTimeout: &t, NegativeTimeout: &t,
			NullPermissions: true, // mode 0 is a real mode, not "use a default"
			UID:             f.uid, GID: f.gid,
		})
		if srv != nil {
			unmount, wait = srv.Unmount, srv.Wait
		}
	}
	if err != nil {
		log.Fatalf("mount: %v", err)
	}
	log.Printf("mounted %s on %s (client %s)", base, *mnt, api.cid)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		for range sig {
			log.Printf("unmounting")
			if err := unmount(); err != nil {
				log.Printf("%v", err)
			}
		}
	}()
	wait()
	if f.j != nil {
		// The data is safe in the journal either way; this only decides whether it is on the drive
		// before the program exits.
		if st := f.j.status(); st["pending"].(int) > 0 {
			log.Printf("unmounted; waiting up to %v for %d pending uploads (%d bytes)", *drainWait, st["pending"], st["pendingBytes"])
		}
		if n, b := f.j.drain(*drainWait); n > 0 {
			log.Printf("%d uploads (%d bytes) are still pending; they are kept in %s and finish when the drive is mounted again with -cache %s", n, b, f.j.dir, *cacheDir)
		} else {
			log.Printf("all uploads done")
		}
		os.WriteFile(filepath.Join(*cacheDir, "status.json"), func() []byte {
			b, _ := json.Marshal(map[string]any{"mounted": false, "pending": f.j.count, "pendingBytes": f.j.bytes, "lastError": f.j.lastErr})
			return b
		}(), 0o600)
	}
	runtime.KeepAlive(lk) // hold the cache directory lock until the mount ends
}

// setAuth sends an account key (rssd_...) as Authorization: Bearer, and any other key (a dev-mode
// drive's KEY secret) as x-key.
func setAuth(h http.Header, key string) {
	if strings.HasPrefix(key, "rssd_") {
		h.Set("Authorization", "Bearer "+key)
	} else {
		h.Set("x-key", key)
	}
}
