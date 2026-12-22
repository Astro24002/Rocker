# Rocker

Rocker is a local-first SSH desktop client for Windows and macOS. It combines
host management, SSH terminals, two-pane SFTP and local port forwarding.
Each host can have multiple terminals alongside independent file browsing
and forwarding sessions. Closing the forwarding page leaves active rules running.

The implementation is independent of Tabby source code. Rocker uses Electron,
React, xterm.js, and `ssh2`.

## Current development roadmap

The [current product roadmap](docs/product-roadmap.md), updated 2026-12-17,
prioritizes v0.8.1 reliability, [v0.8.2 internal architecture](docs/superpowers/specs/2026-12-17-rocker-v0.8.2-architecture.md),
then v0.9.x SSH compatibility and migration. It links the requirements, repair designs, acceptance
criteria and ordered delivery plan. These are planned completion gates, not
claims that native installation, external-host testing or the new compatibility
features have already passed. Historical release summaries below retain their
original scope; they do not define the current backlog.

## v0.8.0

This release adds an independent SSH connection for Host forwarding workspaces,
accurate SSH History duration/outcomes, and more reliable SFTP cancellation and
cleanup. It also removes Snippets and the inert forwarding startup-policy setting.
Consolas defaults and the native SSH private-key picker from v0.7.3 RC3 are included.

Named workspace save/restore remains planned, not implemented in this release.
Native installed-app and external-host validation remain deferred. See the
[release notes](docs/releases/v0.8.0-notes.md) and
[verification record](docs/releases/v0.8.0-verification.md).

## First-release features

- Local host profiles, groups, favorites, and OpenSSH config import.
- Password, private-key file, and SSH Agent authentication.
- First-use host fingerprint confirmation and changed-key blocking.
- Session-level duplicate, rename, horizontal split, and close actions backed by
  real SSH PTY channels.
- Matching sessions in one window reuse a verified SSH connection; new windows
  always create an independent connection.
- User-triggered Linux `ss`/`netstat` port recommendations and controlled local forwarding.
- Local connection history.
- English UI by default with optional Simplified Chinese.

## v0.4.0 release status

Rocker v0.4.0 is the Terminal Productivity release line. It includes
per-Session terminal search, the shared Command Palette, terminal and Session
context actions, recent-session navigation, and live terminal appearance
settings while preserving SSH, PTY, Host Key, and connection reuse contracts.

The release source uses package version `0.4.0` and tag `v0.4.0`. The GitHub
Actions release workflow publishes only the six Windows/macOS installer and
archive assets produced by the platform runners. Native Windows/macOS startup
coverage remains deferred for the v0 line, and the 30-minute long soak remains
a v1 release gate. See the [verification record](docs/releases/v0.4.0-implementation-verification.md)
and [smoke checklist](docs/releases/v0.4.0-smoke-checklist.md).

SFTP is in the v0.7 candidate line with a real main-process service,
typed bridge, local and remote directory browsing, and a split Local/Host workspace.
Cloud sync, mobile clients, ProxyJump, remote forwarding, and Dynamic SOCKS5
are not part of the first release.

## v0.6.0 release candidates

The `v0.6.0-rc.1` candidate contains the unified untitled Sessions workspace,
host cards with favorites and sorting, internal Connections History/Trust tabs,
scoped themes, real SSH/xterm/PTy session reuse, and the v0.6 forwarding
manager integration. SSH copies remain independent sessions; PF lifecycle is
owned by the main process and is independent of page visibility.

RC5 is the v0.6 final-candidate baseline. SFTP is intentionally outside that
release boundary. The v0.7 candidate builds on the SFTP foundation with a
main-process service, typed bridge, local and remote directory browsing,
fixture integration tests, and an independent transfer model. Its browser preview
fallback remains demo-only and never stands in for a real SSH/SFTP connection.
See the [v0.7 RC2 verification record](docs/releases/v0.7.0-rc.2-verification.md).

The RC1 candidate was published from tag `v0.6.0-rc.1`; GitHub Actions builds
the six Windows/macOS installer and archive assets and marks the GitHub Release
as a prerelease. See the [RC1 verification record](docs/releases/v0.6.0-rc.1-verification.md).

`v0.6.0-rc.2` constrains the SSH terminal surface to the available stage height
so xterm output cannot resize its own measured container while the terminal is
fitted. See the [RC2 verification record](docs/releases/v0.6.0-rc.2-verification.md).

`v0.6.0-rc.3` selects a Host on single click and creates a new, independently
numbered SSH session on double click (for example, G11 and G11(1)). See the
[RC3 verification record](docs/releases/v0.6.0-rc.3-verification.md).

`v0.6.0-rc.4` refines the unified Sidebar with continuous selected-item
corners, aligned navigation and Session rows, and an overlay Session context
menu that no longer scrolls its source row out of view. Duplicate creates an
independent incrementally named Session such as G11 (1). See the
[RC4 verification record](docs/releases/v0.6.0-rc.4-verification.md).

`v0.6.0-rc.5` adds an inline Session close control on hover and keyboard focus,
using the existing guarded Close command without changing connection ownership.
It also removes the bottom Target/Type/Status strip so Session content fills the
Content Stage. See the
[RC5 verification record](docs/releases/v0.6.0-rc.5-verification.md).

The current v0.7 candidate, `v0.7.0-rc.6`, adds real remote-to-remote SFTP file
and folder moves through the main-process task model, with an in-workspace move
status row shown only while a move is active. See the
[RC6 verification record](docs/releases/v0.7.0-rc.6-verification.md).

## Requirements

- Node.js 20 or newer. CI uses Node.js 24.
- npm 10 or newer.
- Windows or macOS to run a native packaged build.

## Development

Install dependencies and launch the Electron development window:

```bash
npm install
npm run dev
```

Build all Electron process bundles without packaging:

```bash
npm run build
```

## Quality checks

```bash
npm test
npm run typecheck
npm run build
```

The test suite includes connection and terminal lifecycle fakes, host-key
verification, encrypted storage boundaries, port parsing, forwarding lifecycle,
state models, localization, and packaging metadata.

## Packaging

Build a Windows NSIS installer on Windows:

```bash
npm run dist:win
```

Build macOS DMG and ZIP artifacts on macOS:

```bash
npm run dist:mac
```

Apple code signing/notarization and Windows code signing require platform
credentials and are intentionally not enabled in local development builds.

## Local data

Rocker writes host metadata, settings, accepted host fingerprints, and
connection history under Electron's per-user application data directory:

- Windows: `%APPDATA%/Rocker`
- macOS: `~/Library/Application Support/Rocker`

Passwords and private-key passphrases are encrypted with Electron `safeStorage`
(DPAPI on Windows and Keychain-backed protection on macOS). Private key files are
not copied into Rocker; only their paths are stored.

## Project structure

```text
electron/        Electron main/preload, SSH, ports, storage, and IPC
src/             React renderer, features, localization, and desktop styles
tests/           Main-process, parser, storage, and packaging tests
build/           Rocker application icon resources
docs/            Approved product design and implementation plan
```
