# Releases and the desktop app

This page covers how the native clients are built, published and installed on Linux and macOS: the
`remotessd-mount` binary, `install.sh`, `remotessd mount` in the CLI, and the Electron desktop app.

## The release host

Everything the clients download lives under one base URL, the **release base**. It defaults to
`https://app.remotessd.com/releases` and can be changed in one place per client:

| Client | Setting |
| --- | --- |
| `install.sh` | `REMOTESSD_RELEASES` |
| `remotessd mount` (CLI) | `REMOTESSD_RELEASES` |
| Desktop app (updates) | `REMOTESSD_RELEASES`, or `"releases"` in its `settings.json` |

Layout under the release base:

```
install.sh
mount/latest                                   newest version, e.g. "0.1.0"
mount/<version>/remotessd-mount-linux-amd64
mount/<version>/remotessd-mount-linux-arm64
mount/<version>/SHA256SUMS
desktop/linux/latest-linux.yml                 electron-updater feed (generic provider)
desktop/linux/remoteSSD-<version>-x86_64.AppImage
desktop/linux/remoteSSD-<version>-amd64.deb    (and the arm64 builds)
desktop/mac/latest-mac.yml                     electron-updater feed for macOS
desktop/mac/remoteSSD-<version>-universal.zip  what the updater downloads
desktop/mac/remoteSSD-<version>-universal.dmg  what people download and open
```

Any static file host works. The drive Worker can serve it from R2: requests to `/releases/<path>` and
`/install.sh` are answered from objects named `<RELEASES_PREFIX><path>` in the bucket bound as
`RELEASES` (`do-proto/src/releases.js`). `RELEASES_PREFIX` defaults to `releases/`; the bundled
wrangler configs bind `RELEASES` to the chunk bucket, so the files sit under `releases/` next to the
chunks. Versioned files are served with a one-year immutable cache, `latest` pointers, `install.sh`
and the update feed with a one-minute cache. Range requests are supported, including several ranges in
one request (`multipart/byteranges`), which the AppImage updater uses to download only the blocks that
changed between versions.

To serve `install.sh` at `https://remotessd.com/install.sh`, have the website return the same file as
`<release base>/install.sh` (copy it at deploy time or proxy that one path).

## Building a release

```sh
release/build.sh 0.1.0                        # into dist/releases
(cd desktop && npm ci && sh scripts/prepare-mount.sh && npm run dist:x64 && npm run dist:arm64)
mkdir -p dist/releases/desktop/linux && cp desktop/dist/*.AppImage desktop/dist/*.deb desktop/dist/latest-linux*.yml dist/releases/desktop/linux/
(cd do-proto && ../release/publish.sh ../dist/releases <bucket>)
```

- `release/build.sh` builds `remotessd-mount` for linux amd64 and arm64 with `CGO_ENABLED=0`,
  `-trimpath`, `-buildvcs=false` and an empty build id, and stamps the version
  (`remotessd-mount -version`). The same source and Go version produce byte-identical binaries, so anyone
  can rebuild a release and compare it with `SHA256SUMS`.
- `release/publish.sh` uploads a release folder with wrangler. Versioned files go first and the
  pointers (`mount/latest`, `latest-linux.yml`, `install.sh`) last, so a client never sees a pointer to
  files that aren't there yet.

## install.sh

```sh
curl -fsSL https://remotessd.com/install.sh | sh
```

It detects the architecture (x86_64 or aarch64), downloads the newest `remotessd-mount` (or
`REMOTESSD_VERSION`), checks it against `SHA256SUMS`, and installs it in `REMOTESSD_INSTALL_DIR`
(default `/usr/local/bin` as root, `~/.local/bin` otherwise). A checksum mismatch installs nothing. It
then checks for `fusermount3` and `/dev/fuse` and, if either is missing, says how to install FUSE 3 with
the system's package manager.

## remotessd mount

The CLI starts the mount with its saved login; see [cli/README.md](../cli/README.md#mount-the-drive-as-a-folder-linux).
`remotessd mount --enable` installs a systemd user service so the drive is mounted again after a
restart.

## Desktop app (`desktop/`)

The window shows the hosted web app; the app adds the native mount, a tray icon and updates. Phone
apps can wrap the same web app with Capacitor (see "Web app and native shells" in [API.md](API.md)).

### Security

- The window is sandboxed, with context isolation and no Node integration. Its preload exposes one
  function, `window.remoteSSDShell.openExternal(url)`, and the main process accepts it only from a page
  on the app's origin and only for `https:`, `http:` and `mailto:` URLs.
- The window shows exactly one origin (default `https://app.remotessd.com`; set `REMOTESSD_APP_ORIGIN`
  or `"origin"` in `settings.json`). Navigation to any other origin, new windows and downloads go to
  the system browser. Web views are blocked, and permission requests are denied.
- The user agent ends in `remoteSSD-Desktop/<version>`, which the web app uses to detect the shell.
- Before loading the origin, the app calls `GET /api/mobile/compatibility`; if the service can't be
  reached it shows an offline page and tries again.
- If a script or stylesheet of the page fails or comes back as an HTML page, the app clears its cache
  and reloads (up to four times). The drive Worker also answers a missing `/assets/*` file with a 404
  that isn't cached, instead of the web app's HTML page with the year-long asset cache header: right
  after a deploy, new hashed files can be missing at some locations for a short while, and a browser
  that kept the HTML copy would show the app without styles until its cache was cleared.

### Sign-in and the drive key

People sign in on the web app's normal sign-in page. When the app sees a session, it creates an agent
key named `Desktop: <hostname>` with `POST /api/keys` and gives that key to the mount, so the mount
never uses the session. The key shows in the web app's key list and can be revoked there. It is stored
encrypted in `~/.config/remoteSSD/drive-key.json`: with the system keyring through Electron's
`safeStorage` (libsecret or KWallet) when one is available, otherwise with AES-256-GCM under a key
derived from a separate random secret and the machine id.

"Sign out" in the tray unmounts the drive, revokes the key, ends the session and clears the web app's
storage. Signing out inside the web app also unmounts and forgets the key (the key itself can then be
revoked from any other session).

### Mount and tray

The app runs the `remotessd-mount` binary it ships with (`resources/bin/remotessd-mount`; override with
`REMOTESSD_MOUNT_BIN`) on `~/remoteSSD` (`REMOTESSD_MOUNT_DIR` or `"mountDir"`). It uses the same cache
folder as the CLI (`~/.cache/remotessd/mount-<drive>`), so a mount started by either is seen by the
other, and the cache lock prevents mounting the same drive twice.

The tray reads the mount's `status.json` and its `/status` endpoint (the unix socket `control.sock` in
the cache folder, see the control endpoint in MOUNT.md) every second:

| Tray state | When |
| --- | --- |
| Mounted, up to date | mounted, nothing waiting |
| Uploading N files | N changes in the journal not yet on the drive |
| Offline | the change feed is down or uploads are waiting to retry |
| Error | the mount failed or stopped, or the drive refused a save |
| Not mounted / Not signed in | |

The tray menu has: Open remoteSSD, Open folder, Mount or Unmount drive, Start at login (XDG autostart),
Check for updates, Sign out and Quit. Pausing uploads is not offered because the mount has no pause.
Quitting with uploads pending asks whether to finish them first or quit now; either way they are safe in
the journal and resume at the next start.

### Packaging and updates

`npm run dist:x64` / `dist:arm64` build an AppImage and a `.deb` with electron-builder (the `.deb`
depends on `fuse3`). Run `scripts/prepare-mount.sh` first to copy the mount binaries into `bin/`.
The AppImage updates itself with electron-updater from `<release base>/desktop/linux/latest-linux.yml`.
Linux builds are not code-signed.

### macOS

The Mac app is one universal (Apple silicon and Intel) `remoteSSD.app` with `remotessd-mount` in
`Contents/Resources/bin`. It mounts the drive through a local NFS server (see the macOS section of
[MOUNT.md](MOUNT.md)), so it needs no system extension and no administrator password.

- The tray icon is a menu-bar item with the same states and menu as on Linux; its icons are template
  images that follow the light or dark menu bar. The app has no Dock icon while its window is closed.
- The drive key is encrypted with `safeStorage`, which on macOS keeps its key in the login Keychain.
- "Start at login" adds the app to Login Items (System Settings, General, Login Items); started at
  login, it opens with its window hidden.
- The cache folder is `~/Library/Caches/remotessd/mount-<drive>`, the mount folder `~/remoteSSD`.
- Updates: electron-updater reads `<release base>/desktop/mac/latest-mac.yml` and installs the zip.

Build on a Mac with Go, Node and Xcode's command line tools:

```sh
cd desktop && npm ci
sh scripts/prepare-mount-mac.sh            # universal remotessd-mount into bin/darwin-universal
npm run dist:mac                           # dist/remoteSSD-<version>-universal.dmg and .zip, latest-mac.yml
mkdir -p ../dist/releases/desktop/mac && cp dist/*.dmg dist/*.zip dist/latest-mac.yml ../dist/releases/desktop/mac/
```

#### Signing

`dist:mac` signs the app, every binary inside it (Electron's frameworks and helper apps, and
`Contents/Resources/bin/remotessd-mount`) and the DMG with a Developer ID Application certificate,
with the hardened runtime, a secure timestamp and `resources/mac/entitlements.plist` (JIT for V8; the
helper inherits the same entitlements). Nothing about the identity is in `package.json`; it comes
from the environment:

| Variable | Meaning |
| --- | --- |
| `CSC_NAME` | The certificate's name without the `Developer ID Application:` prefix, e.g. `Example Inc (ABCDE12345)` |
| `CSC_KEYCHAIN` | Keychain that holds it, if not the login keychain, e.g. `~/Library/Keychains/build.keychain-db` |
| `CSC_LINK`, `CSC_KEY_PASSWORD` | Alternatively, a `.p12` file (path or base64) and its password, for CI |

A separate build keychain has to be unlocked for the build, and its key needs a partition list that
lets `codesign` use it without a prompt (needed once after a key is imported):

```sh
security unlock-keychain "$CSC_KEYCHAIN"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s "$CSC_KEYCHAIN"
CSC_KEYCHAIN="$CSC_KEYCHAIN" CSC_NAME="Example Inc (ABCDE12345)" npm run dist:mac
security lock-keychain "$CSC_KEYCHAIN"
```

#### Notarization

With an App Store Connect API key in the environment, electron-builder submits the app to Apple's
notary service, waits for the result and staples the ticket to the app before it builds the zip and
the DMG:

| Variable | Meaning |
| --- | --- |
| `APPLE_API_KEY` | Path of the `AuthKey_<key id>.p8` file |
| `APPLE_API_KEY_ID` | The key's ID |
| `APPLE_API_ISSUER` | The issuer ID shown above the key list in App Store Connect (Users and Access, Integrations) |

(`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` work instead of the API key.) Without
them the build is signed but not notarized, and Gatekeeper refuses it on other Macs.

The DMG is notarized and stapled on its own afterwards. Stapling changes the file, so update the
DMG's entry in `latest-mac.yml` (the updater itself only downloads the zip):

```sh
xcrun notarytool submit dist/remoteSSD-<version>-universal.dmg \
  --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
xcrun stapler staple dist/remoteSSD-<version>-universal.dmg
```

Check a release before publishing it:

```sh
codesign --verify --deep --strict --verbose=2 dist/mac-universal/remoteSSD.app
spctl -a -vvv -t execute dist/mac-universal/remoteSSD.app       # accepted, source=Notarized Developer ID
spctl -a -t open --context context:primary-signature -v dist/remoteSSD-<version>-universal.dmg
xcrun stapler validate dist/mac-universal/remoteSSD.app
xcrun stapler validate dist/remoteSSD-<version>-universal.dmg
```

Updates on macOS only install over an app signed by the same team.

### Tests

`desktop/test/e2e.mjs` drives the app with Playwright against a dev deployment (`APP`, `TEST_KEY`) on
a Linux machine with FUSE, under `xvfb-run`, or on a Mac (`APP_PATH=<path>/remoteSSD.app` tests a
packaged build). It checks the window settings, the user agent, the bridge,
sign-in creating the key, mounting, tray states while files upload, the tray menu, and the quit warning.
