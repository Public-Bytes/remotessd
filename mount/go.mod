module remotessd/mount

go 1.24.4

require (
	github.com/coder/websocket v1.8.15
	github.com/go-git/go-billy/v5 v5.6.0
	github.com/hanwen/go-fuse/v2 v2.12.1
	github.com/willscott/go-nfs v0.0.4
)

require (
	github.com/rasky/go-xdr v0.0.0-20170124162913-1a41d1a06c93 // indirect
	github.com/willscott/go-nfs-client v0.0.0-20240104095149-b44639837b00 // indirect
	golang.org/x/sys v0.28.0 // indirect
)

replace github.com/willscott/go-nfs => ./third_party/go-nfs
