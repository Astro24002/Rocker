import { execFile as execFileCallback, execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { build } from "vite"

// An isolated loopback OpenSSH check, never an external-host acceptance result.
const execFile = promisify(execFileCallback)
const repository = resolve(".")
const directory = await mkdtemp(join(tmpdir(), "rocker-openssh-local-"))
let daemon
let daemonExit
let daemonError
try {
  const username = userInfo().username
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) throw new Error("Unsupported local test account name")
  await execFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(directory, "host")])
  await execFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "fixture-passphrase", "-f", join(directory, "identity")])
  const key = execFileSync("ssh-keygen", ["-lf", join(directory, "host.pub"), "-E", "sha256"], { encoding: "utf8" }).split(/\s+/)[1]
  const fingerprint = Buffer.from(key.slice("SHA256:".length), "base64").toString("hex")
  const listener = createServer()
  listener.listen(0, "127.0.0.1")
  await once(listener, "listening")
  const port = listener.address().port
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  const configuration = join(directory, "sshd_config")
  await writeFile(configuration, [
    "ListenAddress 127.0.0.1", `Port ${port}`, `HostKey ${join(directory, "host")}`,
    `PidFile ${join(directory, "sshd.pid")}`, `AuthorizedKeysFile ${join(directory, "identity.pub")}`,
    `AllowUsers ${username}`, "PubkeyAuthentication yes", "AuthenticationMethods publickey",
    "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no",
    "StrictModes no", "PermitRootLogin yes", "AllowTcpForwarding local", "Subsystem sftp internal-sftp",
    "SetEnv HISTFILE=/dev/null"
  ].join("\n") + "\n", { mode: 0o600 })
  daemon = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", configuration], { stdio: ["ignore", "ignore", "pipe"] })
  daemonExit = new Promise(resolve => {
    daemon.once("exit", resolve)
    daemon.once("error", error => { daemonError = error; resolve() })
  })
  // Consume daemon logs without exporting account or temporary key details.
  daemon.stderr.resume()
  await waitForDaemon(port)
  await symlink(join(repository, "node_modules"), join(directory, "node_modules"), "dir")
  const entry = join(directory, "verify.ts")
  const source = path => JSON.stringify(join(repository, path))
  await writeFile(entry, `
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { SshConnectionManager } from ${source("electron/ssh/connection-manager.ts")}
import { TerminalSessionManager } from ${source("electron/ssh/terminal-session-manager.ts")}
import { JsonHostKeyStore } from ${source("electron/ssh/host-key-store.ts")}
import { SftpManager } from ${source("electron/sftp/sftp-manager.ts")}
import { ForwardingManager } from ${source("electron/ports/forwarding-manager.ts")}

const directory = process.argv[2]
const port = Number(process.argv[3])
const username = process.argv[4]
const fingerprint = process.argv[5]
const owner = { webContentsId: 801, rendererGeneration: 1 }
const otherOwner = { webContentsId: 802, rendererGeneration: 1 }
const firstId = "11111111-1111-4111-8111-111111111111"
const secondId = "22222222-2222-4222-8222-222222222222"
const hostKeys = new JsonHostKeyStore(join(directory, "host-keys.json"))
await hostKeys.trust("127.0.0.1", port, fingerprint)
const connections = new SshConnectionManager({
  resolve: async () => ({ host: "127.0.0.1", port, username, authMethod: "privateKey", identityFile: join(directory, "identity"), passphrase: "fixture-passphrase", readyTimeoutMs: 5000, securityContextKey: "openssh-local" }),
  hostKeys, promptForHostKey: async () => { throw new Error("Pinned test Host Key must not prompt") }
})
const terminal = new TerminalSessionManager({ connections })
const sftp = new SftpManager(connections)
const forwarding = new ForwardingManager(connections)
const received = new Map()
terminal.onEvent(({ event }) => {
  if (event.kind !== "output") return
  terminal.ackOutput(event.packet.sessionId, event.packet.channelGeneration, event.packet.sequence)
  received.set(event.packet.sessionId, (received.get(event.packet.sessionId) ?? "") + new TextDecoder().decode(event.packet.bytes))
})
let echo = createServer(socket => socket.pipe(socket))
let echoPort = 0
let other
async function listenEcho() {
  echo.listen(echoPort, "127.0.0.1")
  await once(echo, "listening")
  echoPort = echo.address().port
}
async function request(port) {
  const socket = createConnection({ host: "127.0.0.1", port })
  socket.setTimeout(5000, () => socket.destroy(new Error("Forwarding request timed out")))
  try {
    return await new Promise((resolve, reject) => {
      socket.once("connect", () => socket.write("forwarding-payload"))
      socket.once("data", data => resolve(data.toString()))
      socket.once("error", reject)
      socket.once("close", () => reject(new Error("Forwarding request closed without data")))
    })
  } finally { socket.destroy() }
}
async function waitFor(predicate) {
  const deadline = Date.now() + 10000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("OpenSSH verification timed out")
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
async function completed(start) {
  assert.equal(start.kind, "started")
  await waitFor(() => {
    const task = sftp.listTransfers(owner).find(t => t.id === start.task.id)
    if (task?.status === "failed") throw new Error("OpenSSH SFTP transfer failed")
    return task?.status === "completed"
  })
}
try {
  const first = await terminal.open({ sessionId: firstId, hostId: "local-openssh", cols: 80, rows: 24, owner })
  const second = await terminal.open({ sessionId: secondId, hostId: "local-openssh", cols: 80, rows: 24, owner })
  terminal.write(first.sessionId, first.channelGeneration, "printf 'ROCKER_%s\\n' 'FIRST'\\n")
  terminal.write(second.sessionId, second.channelGeneration, "printf 'ROCKER_%s\\n' 'SECOND'\\n")
  await waitFor(() => received.get(firstId)?.includes("ROCKER_FIRST") && received.get(secondId)?.includes("ROCKER_SECOND"))
  terminal.resize(first.sessionId, first.channelGeneration, { cols: 120, rows: 40 })
  other = await connections.acquire({ hostId: "local-openssh", owner: otherOwner, kind: "terminal" })
  const workspace = await sftp.open("files", "local-openssh", owner)
  assert.equal((await sftp.list(workspace.workspaceId, ".", owner)).path, homedir())
  const upload = join(directory, "upload")
  const remote = join(directory, "remote")
  await mkdir(join(upload, "nested"), { recursive: true })
  await mkdir(remote)
  const content = Buffer.from("fixture-content\\0".repeat(4096))
  await writeFile(join(upload, "nested", "payload.bin"), content)
  await writeFile(join(upload, ".hidden"), "hidden fixture")
  const selection = await sftp.selectUpload("files", remote, upload, owner)
  await completed(await sftp.upload(selection.selectionId, false, owner))
  const download = join(directory, "download")
  const selected = await sftp.selectDownload("files", join(remote, "upload"), download, owner)
  await completed(await sftp.download(selected.selectionId, false, owner))
  const digest = value => createHash("sha256").update(value).digest("hex")
  assert.equal(digest(await readFile(join(remote, "upload", "nested", "payload.bin"))), digest(content))
  assert.equal(digest(await readFile(join(download, "nested", "payload.bin"))), digest(content))
  assert.equal(digest(await readFile(join(upload, "nested", "payload.bin"))), digest(content))
  assert.equal(await readFile(join(download, ".hidden"), "utf8"), "hidden fixture")
  await sftp.rename("files", join(remote, "upload", ".hidden"), join(remote, "upload", "renamed"), owner)
  await sftp.remove("files", join(remote, "upload", "renamed"), "file", owner)
  await sftp.mkdir("files", join(remote, "empty"), owner)
  await sftp.remove("files", join(remote, "empty"), "directory", owner)
  await listenEcho()
  const connectionId = terminal.connectionIdForSession(first.sessionId)
  const forward = await forwarding.start(connectionId, { localAddress: "127.0.0.1", localPort: 0, remoteAddress: "127.0.0.1", remotePort: echoPort }, owner)
  assert.equal(await request(forward.localPort), "forwarding-payload")
  await new Promise((resolve, reject) => echo.close(error => error ? reject(error) : resolve()))
  await assert.rejects(request(forward.localPort))
  assert.equal(forwarding.get(forward.id).status, "forwarding")
  echo = createServer(socket => socket.pipe(socket))
  await listenEcho()
  assert.equal(await request(forward.localPort), "forwarding-payload")
  await terminal.close(first.sessionId)
  terminal.write(second.sessionId, second.channelGeneration, "printf 'ROCKER_%s\\n' 'SURVIVES'\\n")
  await waitFor(() => received.get(secondId)?.includes("ROCKER_SURVIVES"))
  assert.equal((await connections.execOnConnection(other.connectionId, "printf other-window")).trim(), "other-window")
} finally {
  let cleanupFailed = false
  for (const service of [forwarding, sftp, terminal, connections]) {
    try { await service.releaseOwner(owner) } catch { cleanupFailed = true }
  }
  try {
    if (other) assert.equal((await connections.execOnConnection(other.connectionId, "printf isolated")).trim(), "isolated")
  } finally {
    await connections.releaseOwner(otherOwner)
    if (echo.listening) await new Promise(resolve => echo.close(resolve))
  }
  assert.equal(cleanupFailed, false)
}
assert.ok(Object.values(connections.resourceSnapshot()).every(value => value === 0))
assert.ok(Object.values(terminal.resourceSnapshot()).every(value => value === 0))
assert.ok(Object.values(sftp.resourceSnapshot()).every(value => value === 0))
assert.ok(Object.values(forwarding.resourceSnapshot()).every(value => value === 0))
process.stdout.write("ROCKER_OPENSSH_LOCAL=PASS encrypted-key,Host-Key,two-PTY,SFTP-home,directory-upload-download,SHA256,source-preserved,rename-delete,PF-service-restart,window-isolation,resource-baseline\\n")
`, "utf8")
  await build({ configFile: false, logLevel: "error", build: { ssr: entry, outDir: directory, emptyOutDir: false, rollupOptions: { output: { entryFileNames: "verify.mjs" } } } })
  const result = await execFile(process.execPath, [join(directory, "verify.mjs"), directory, String(port), username, fingerprint], { timeout: 45000 })
  process.stdout.write(result.stdout)
} finally {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGTERM")
  await daemonExit?.catch(() => undefined)
  await rm(directory, { recursive: true, force: true })
}

async function waitForDaemon(port) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (daemonError) throw new Error("Isolated OpenSSH executable could not be launched")
    if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error("Isolated OpenSSH could not start under this account")
    const ready = await new Promise(resolve => {
      const socket = createConnection({ host: "127.0.0.1", port })
      socket.once("connect", () => { socket.destroy(); resolve(true) })
      socket.once("error", () => { socket.destroy(); resolve(false) })
    })
    if (ready) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error("Isolated OpenSSH startup timed out")
}
