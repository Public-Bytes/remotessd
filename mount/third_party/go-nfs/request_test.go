package nfs

import (
	"bytes"
	"errors"
	"fmt"
	"syscall"
	"testing"
	"testing/iotest"
)

func TestReadOpaqueShortReads(t *testing.T) {
	for _, n := range []int{0, 3, 28, 64} {
		data := bytes.Repeat([]byte{0xab}, n)
		var msg bytes.Buffer
		msg.Write([]byte{0, 0, 0, byte(n)})
		msg.Write(data)
		msg.Write(make([]byte, (4-n%4)%4))
		msg.Write([]byte{1, 2, 3, 4}) // the next field
		// A reader that returns one byte per Read, as a buffered connection may at its edge.
		r := iotest.OneByteReader(&msg)
		got, err := readOpaque(r)
		if err != nil || !bytes.Equal(got, data) {
			t.Fatalf("%d bytes: got %x, %v", n, got, err)
		}
		next := make([]byte, 4)
		if _, err := r.Read(next[:1]); err != nil || next[0] != 1 {
			t.Fatalf("%d bytes: padding not skipped (%v)", n, next[0])
		}
	}
}

func TestRefineStatus(t *testing.T) {
	cases := []struct {
		in   error
		want NFSStatus
	}{
		{&NFSStatusError{NFSStatusIO, syscall.ENOTEMPTY}, NFSStatusNotEmpty},
		{&NFSStatusError{NFSStatusAccess, fmt.Errorf("x: %w", syscall.ENAMETOOLONG)}, NFSStatusNameTooLong},
		{syscall.EFBIG, NFSStatusFBig},
		{&NFSStatusError{NFSStatusExist, syscall.EIO}, NFSStatusExist}, // a specific status stays
	}
	for _, c := range cases {
		var se *NFSStatusError
		if !errors.As(refineStatus(c.in), &se) || se.NFSStatus != c.want {
			t.Errorf("%v: got %v, want %v", c.in, se, c.want)
		}
	}
	if refineStatus(nil) != nil {
		t.Error("nil error refined")
	}
}
