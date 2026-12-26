// Only octal digits and backslashes cross the command boundary. Never type into
// a running PTY: its foreground process may not be a shell.
export function initialDirectoryCommand(path: string): string {
  if (!path.startsWith('/') || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) throw new Error('Invalid initial directory')
  const bytes = Array.from(Buffer.from(path), b => `\\0${b.toString(8).padStart(3, '0')}`).join('')
  return `exec /bin/sh -c 'dir=$(printf "%b" "${bytes}"); cd "$dir" || :; exec "$SHELL" -i'`
}

// OpenSSH forks a session leader per PTY under the connection's sshd. Linux
// lists those children in fork order. Ignore non-PTY channels (exec/SFTP).
// Only read the selected, foreground login shell's cwd, never its environment.
export function terminalDirectoryCommand(index: number, count: number): string {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 0 || index >= count) {
    throw new Error("Invalid terminal position")
  }
  return `exec /bin/sh -c '
    set -ef
    parent=/proc/$PPID
    read -r server < "$parent/comm"
    case "$server" in sshd|sshd-session) ;; *) exit 1;; esac
    seen=0
    for pid in $(cat "$parent/task/$PPID/children"); do
      [ "$pid" != "$$" ] || continue
      read -r stat < "/proc/$pid/stat"
      set -- \${stat##*) }
      [ "$2" = "$PPID" ] || exit 1
      [ "$5" != 0 ] || continue
      [ "$4" = "$pid" ] || exit 1
      if [ "$seen" = ${index} ]; then
        [ "$6" = "$pid" ] || exit 1
        target=$pid
      fi
      seen=$((seen+1))
    done
    [ "$seen" = ${count} ] || exit 1
    read -r shell < "/proc/$target/comm"
    case "$shell" in sh|bash|dash|zsh|fish|ksh|ash) ;; *) exit 1;; esac
    readlink -z "/proc/$target/cwd"
  '`
}

export function parseTerminalDirectory(output: string): string | undefined {
  if (!output.endsWith("\0")) return
  const path = output.slice(0, -1)
  if (!path.startsWith("/") || path.startsWith("//") || path.endsWith(" (deleted)") ||
    path.trim() !== path || /[\\\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffd]/.test(path) ||
    path.split("/").some(segment => segment === "." || segment === "..")) return
  return path
}
