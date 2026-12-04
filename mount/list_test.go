package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

// A fake drive with n entries in /big that pages its listing when it can, or ignores limit like an
// older drive.
func listServer(t *testing.T, n int, pages bool) (*API, *int) {
	reqs := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqs++
		q := r.URL.Query()
		if r.URL.Path != "/d/-/list" || q.Get("path") != "/big" || q.Get("data") != "1" {
			t.Errorf("unexpected request %s", r.URL)
		}
		names := make([]string, n)
		for i := range names {
			names[i] = fmt.Sprintf("/big/f%05d", i)
		}
		start, end := 0, n
		if pages {
			lim, _ := strconv.Atoi(q.Get("limit"))
			for start < n && q.Get("cursor") != "" && names[start] <= q.Get("cursor") {
				start++
			}
			end = min(n, start+lim)
		}
		ents := []map[string]any{}
		for _, p := range names[start:end] {
			ents = append(ents, map[string]any{"path": p, "kind": "f"})
		}
		res := map[string]any{"entries": ents}
		if pages {
			res["next"] = nil
			if end < n {
				res["next"] = names[end-1]
			}
		}
		json.NewEncoder(w).Encode(res)
	}))
	t.Cleanup(srv.Close)
	cnt := &Counters{Net: map[string]int64{}, Hit: map[string]int64{}, Misc: map[string]int64{}, Lat: map[string]*latStat{}}
	return &API{base: srv.URL, key: "k", drive: "-", hc: srv.Client(), sem: make(chan struct{}, 4), cnt: cnt}, &reqs
}

func TestListDirFollowsPages(t *testing.T) {
	api, reqs := listServer(t, 2*listPage+5, true)
	got, err := api.listDir("/big")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2*listPage+5 || *reqs != 3 {
		t.Fatalf("got %d entries in %d requests, want %d in 3", len(got), *reqs, 2*listPage+5)
	}
	seen := map[string]bool{}
	for _, m := range got {
		if seen[m.Path] {
			t.Fatalf("%s listed twice", m.Path)
		}
		seen[m.Path] = true
	}
}

func TestListDirWithoutPaging(t *testing.T) {
	api, reqs := listServer(t, 30, false)
	got, err := api.listDir("/big")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 30 || *reqs != 1 {
		t.Fatalf("got %d entries in %d requests, want 30 in 1", len(got), *reqs)
	}
}
