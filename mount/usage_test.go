package main

import (
	"testing"
	"time"
)

func TestStatfsBlocks(t *testing.T) {
	if total, free := statfsBlocks(1<<30, 10<<30, true); total != 10<<30/4096 || free != 9<<30/4096 {
		t.Fatalf("got %d %d", total, free)
	}
	if _, free := statfsBlocks(11<<30, 10<<30, true); free != 0 {
		t.Fatalf("over the limit must report no free space, got %d", free)
	}
	if total, free := statfsBlocks(0, 0, false); total != 1<<38 || free != total {
		t.Fatalf("unknown size: %d %d", total, free)
	}
}

func TestUsageCache(t *testing.T) {
	var c usageCache
	calls := make(chan struct{}, 10)
	release := make(chan struct{})
	fetch := func() (uint64, uint64, error) { calls <- struct{}{}; <-release; return 5, 100, nil }
	if _, _, ok := c.get(fetch); ok {
		t.Fatal("first get must not wait for the answer")
	}
	<-calls
	c.get(fetch) // a refresh is already running
	close(release)
	for i := 0; ; i++ {
		if u, l, ok := c.get(fetch); ok {
			if u != 5 || l != 100 {
				t.Fatalf("got %d %d", u, l)
			}
			break
		}
		if i > 200 {
			t.Fatal("no answer")
		}
		time.Sleep(5 * time.Millisecond)
	}
	c.get(fetch) // fresh for a minute
	time.Sleep(20 * time.Millisecond)
	if len(calls) != 0 {
		t.Fatal("fetched again before the cache period ended or while one was running")
	}
}

func TestUsageCacheDenied(t *testing.T) {
	var c usageCache
	n := 0
	fetch := func() (uint64, uint64, error) { n++; return 0, 0, &apiErr{status: 403} }
	c.get(fetch)
	for i := 0; i < 200; i++ {
		c.mu.Lock()
		d := c.denied
		c.mu.Unlock()
		if d {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	c.mu.Lock()
	c.next = time.Time{}
	c.mu.Unlock()
	if _, _, ok := c.get(fetch); ok || n != 1 {
		t.Fatalf("a refused key must not be asked again: ok=%v calls=%d", ok, n)
	}
}
