<img src="build/icon.png" width="72" alt="">

# Rocker

Rocker is a local-first SSH client for Windows and macOS. Open multiple shells on one host, copy files alongside a terminal, and keep a local port forward running while you work elsewhere.

**English** · [简体中文](README.zh-CN.md) · [Documentation](docs/README.md) · [Roadmap](docs/product-roadmap.md) · [Contributing](CONTRIBUTING.md)

## Install

Download [Rocker v0.8.1](https://github.com/Astro24002/Rocker/releases/tag/v0.8.1) from GitHub Releases. Choose a package for your operating system and processor. No Node.js installation is needed to run a packaged build.

| System | Intel / AMD x64 | Apple silicon / Windows on Arm |
| --- | --- | --- |
| Windows | `x64.exe` | `arm64.exe` |
| macOS | `x64.dmg` or `x64.zip` | `arm64.dmg` or `arm64.zip` |

The table shows filename endings. The macOS packages are not Developer ID signed. Native installation, upgrade and external-host checks remain pending for this release. Read the [release notes and known limitations](docs/releases/v0.8.1-notes.md) before upgrading.

Testing the next version? [v0.9.0-rc.11](https://github.com/Astro24002/Rocker/releases/tag/v0.9.0-rc.11) is a **preview**, not the stable release. On Windows, use the installer for your processor. It updates a detected installation in place, skips a healthy same-version install and blocks downgrades. Back up your data first. Native upgrades still need verification.

The [post-RC11 fixes](docs/releases/2027-01-02-v0.9.0-closeout.md) for typing immediately after clicking an SSH session and retrying interrupted remote copies are not in the RC11 download.

## Connect to your first host

1. Choose **Hosts → Add Host**. Enter the host name, address, SSH port and username.
2. Choose **Password** or **Private key file**, provide the credentials and select **Save Host**.
3. Double-click the host card. Verify the host key fingerprint with the administrator through a trusted channel before accepting it. If the key changes unexpectedly, stop and verify it again.

| To… | In Rocker |
| --- | --- |
| Open a second shell | Double-click the same host again. Each terminal has its own output and working directory. |
| Copy files or directories | Open **SFTP** or use **Open SFTP** from a terminal. The latter starts in the terminal directory when known, otherwise in the remote home directory. |
| Forward a port | Select **Open Forwarding** on a host. Leaving the page keeps the listener running. Stop the rule explicitly to free the local port. |
| Review a connection | Filter **History** by type and status. Review trusted host keys under **Settings → Trust**. |

Rocker starts in English. Select Simplified Chinese in **Settings**. Quitting ends active sessions and forwards; they do not restart automatically.

## Hosts in the v0.9.0 preview

Paste one line such as `ssh deploy@node.example -p 2222` into Hosts. A green Connect button means the target is valid, not connected. Press Enter to start. A new host is saved only after its first terminal opens. Failed connections appear in History; manual profiles may still be saved offline.

Use the pencil to edit, rename from the preview card and favorite in the dialog header. A private key takes priority over a separately saved password. After confirmation, Rocker tries the saved password once and can replace it after successful sign-in. An optional absolute initial directory applies to new supported Unix shells only. Review this path too when sharing configuration exports.

Add a named key in **Settings → Credentials**, then choose **Set a key** on a host. Existing per-host files continue to work. Unlink a key from all hosts before removing it. Removal never deletes the private key file. The library is local to this installation. Configuration exports keep per-host file references, not library links.

Eight dots indicate a saved password, regardless of its length. The eye shows it for up to ten seconds in the active window. Viewing alone does not change it. The Favorites filter and sort order persist across restarts.

## Import Hosts in the v0.9.0 preview

In **Hosts → Import Hosts**, choose one UTF-8 OpenSSH config, CSV or TSV file (up to 2 MiB and 256 hosts). Format detection uses the contents, not the extension. Changing the file replaces the preview. OpenSSH `Include` still resolves within the allowed directories.

Tables require `Label` and `Hostname/IP` headers. Add `Username`, `Port` (default 22), `Protocol` (SSH only), `Notes`, `KeyPath`, `Password` and `Passphrase` as needed. Groups and tags are ignored. Use a local absolute key path or `~/`. Fix fields in the preview, choose a missing key, or rename duplicates individually or in bulk. Existing hosts are never overwritten. Only checked, valid rows are saved; no connection is made.

Passwords and passphrases are excluded unless you opt in and confirm. Only use trusted files. The source file remains unchanged and may contain plaintext secrets. A key path check does not verify authentication.

## SSH terminal in the v0.9.0 preview

Rocker Forest is the only built-in theme. Settings keeps the theme picker. Hosts can inherit the global theme or explicitly select Forest. Old Dracula and Paper settings fall back to Forest globally and inherit the global theme per host. The next settings save removes retired overrides.

Forest keeps its neutral black background and uses deeper ANSI blues. Regular text (400) has a matching outline: 0.12 px for the four Forest greens and 0.20 px for other colors. Bold text (700) has no outline, regardless of the bright colors preference.

The development build offers five offline fonts under **Settings → Terminal**: JetBrains Mono (default, 13 px), Cascadia Mono, Fira Code, Source Code Pro and IBM Plex Mono. The menu lists names only; the preview uses the selected font. Matching legacy names use the bundled font, other system choices display JetBrains Mono without rewriting the preference. CJK fallback depends on local fonts. [Font licenses](public/licenses/). Standard dropdowns share keyboard controls and a check mark. Dedicated SFTP and forwarding host pickers are unchanged.

Selecting text copies it. Right-click pastes; Shift + right-click opens the menu. To copy manually, turn off **Select text to copy & right-click to paste** under **Settings → Terminal** and confirm. Selected text, including sensitive output, can reach the system clipboard.

In the development build, remote programs can copy text via OSC 52 (up to 100 KiB of UTF-8 per write). Any output in the focused, active SSH terminal can replace your clipboard **without a prompt**, independently of local copy-on-select. Check the contents before pasting. Rocker ignores clipboard queries and never pastes automatically. If the program captures the mouse without sending OSC 52, hold Shift while dragging to select locally.

When the remote program enables bracketed paste, Rocker passes a multiline block to xterm once, without adding Enter. The remote program controls editing and execution. Otherwise, even a trailing newline requires confirmation. Esc cancels. Clipboard escape sequences also trigger a warning.

Shells and alternate-screen applications both use 1.0 line height. Rocker prefers WebGL for continuous lines and blocks and falls back to DOM rendering without reconnecting. **Settings → Terminal** previews the font and size together. Choose 12–18px in 1px steps (default 13px). Older or imported sizes outside this range use the nearest limit. This does not change the sidebar.

You can customize keyword colors and review the optional read-only OS detection script. The terminal type applies to new shells. **Settings → Connection** sets the SSH keepalive interval for new connections (15 seconds by default, 0 to disable).

## SFTP in the v0.9.0 preview

Open SFTP from the sidebar and choose Local or a saved host in either pane. Neither pane reads a directory until you choose a source. The other pane’s source stays visible but disabled. In the development build, drag a file or folder between two remote panes to copy it via Rocker. The source stays intact. On a name conflict, save a sibling such as `project_copy` or `report_copy_2.txt`, overwrite one file, or merge folders recursively. A merge keeps destination-only files. It commits files individually, so cancellation does not undo finished files. New folders and files appear under their final names after staging. Check for hidden `.rocker-*.part` remnants if a connection drops. See the [copy rules](docs/architecture.md#remote-copy). Opening SFTP from Hosts still pairs Local with that host.

Drag files or folders from your desktop file manager into a connected remote file list, including the right pane of terminal SFTP. Drop on a folder to upload there, or on the list to use the current directory. The drop location, not keyboard focus, selects the host. Local and unconnected panes do not accept external uploads. Save virtual items to disk first.

Both standalone and terminal SFTP have a toolbar in each directory. **Refresh** reloads just that pane, keeping its sort order, search and **Hidden files** switch. Dotfiles are hidden by default when you open a new session.

Search by filename in each current directory. Matches appear in bold red. Press Esc or click × in the search field to clear it. Modified dates use local time: `Oct 21 09:28` this year and `Oct 21 2025` in other years. Hover for the full timestamp.

Click an ancestor to navigate. Click the current folder or empty space in the path bar to select the full path for copying, then press Esc to return. On Windows, Local starts on the desktop. Choose **This PC** to search known folders and drives. Open a real folder or drive before dropping files. To close, rename or duplicate a remote session, focus its pane and use the command palette.

## Port Forwarding in the v0.9.0 preview

Combine search with one status and one remote port range. Each range counts all saved rules on this host. Searching, filtering, starting and stopping leave that count unchanged. Hover to see how many are forwarding. When filters hide matches, select a suggested range and status to see those rules without losing your search. For multiple groups, choose **Show all matches**. Matching rules appear in remote port order.

The overview and host page use the same text switch to start, stop, resume or retry a forward. Instead of a three-dot menu, select the remote port or rule name to edit, inspect the log, copy the saved SSH command or delete the rule. Deleting a running rule also stops its listener. Select the local port to copy its address.

Look for the radar icon and **Scan remote services** on the host page. In narrow windows the port ranges move below the button so its label stays visible. The dialog copies your search text but not the range or status filters.

The dialog initially shows only services without a saved rule. **New** matches the size of the status switches but has a plus sign. It opens a prefilled rule without starting a forward. If a search matches configured ports, select **Show** in the hint or enable **Show all ports** to control existing forwards.

**Clear** in the search field clears only the dialog text and keeps the checkbox setting. **Rescan** preserves both. Closing the dialog leaves the host page filters and running forwards intact.

## Windows title bar in the v0.9.0 preview

Double-click the empty title bar to maximize on the display under the pointer. The maximize button uses the display containing the largest part of the window. The pointer breaks a tie. Both respect the taskbar.

Dragging a maximized window keeps its size. Release on another display to fit its work area. Double-click again or click Restore to return to the previous size and position. After a cross-display drag, the restored window uses the new display and fits within its work area.

## Local data and upgrades

Rocker stores profiles, settings, trust records and history in `%APPDATA%\Rocker` on Windows or `~/Library/Application Support/Rocker` on macOS. Saved credentials use the configured protection mode. Rocker references private key files by path; keep the original files secure.

Exported configuration templates are plain text. They can include host addresses, usernames, notes and local private key paths, but not the key files themselves. Review these fields before sharing a template.

Before upgrading, quit Rocker and back up the data directory. Keep the backup private. Older versions may discard newer fields, so use the pre-upgrade backup for a rollback. See [known issues](docs/maintenance/2026-12-22-legacy-audit.md) and the [bug report template](.github/ISSUE_TEMPLATE/bug.md) before sharing diagnostics.

## Develop

**Code, documentation, tests and release records must evolve together.** Start every session with [AGENTS.md](AGENTS.md). Follow the [change policy](docs/maintenance/change-policy.md) and run `npm run check:sync` to check the actual diff before handoff.

For each product UI change, review an interactive browser prototype first. After your confirmation, record the design and implementation plan, then change the product page. See the [UI-first workflow](docs/design/README.md#ui-变更先行流程).

Use Node.js 24.x (24.15 or newer), npm 10+ and a full checkout with tags. Develop routine features and fixes directly on `main`. Verify locally, commit, push and check CI. Pull requests are optional for routine work. Use temporary branches to isolate major refactors, experiments or parallel work. Cut `release/vX.Y.Z` from a verified main commit. Branch version fixes from that release line and port them back to main. Use the matching release tag to reproduce a shipped version.

Use an isolated test account for development. A development build can share the installed app's data directory.

```bash
npm ci
npm run dev
```

Run `npm run verify` for change synchronization, type checks, tests, a production build and historical storage checks. Packaging and publication are separate steps. See the [coding and repository conventions](CONTRIBUTING.md), [architecture](docs/architecture.md), [design index](docs/design/README.md) and [release runbook](docs/maintenance/release-process.md).
