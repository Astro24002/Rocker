import { execFile as execFileCallback, execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { appendFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { build } from "vite"

// An isolated loopback OpenSSH check, never an external-host acceptance result.
const execFile = promisify(execFileCallback)
const repository = resolve(".")
const mixedMs = process.argv.includes("--mixed") ? 7_200_000 : process.argv.includes("--mixed-smoke") ? 60_000 : 0
const stressRounds = process.argv.includes("--mixed-stress") ? 720 : 0
if (mixedMs && stressRounds) throw new Error("Use either a time-based run or a fixed round count")
const directory = await mkdtemp(join(tmpdir(), "rocker-openssh-local-"))
let daemon
let daemonExit
let daemonError
let agent
const agentSocket = join(directory, "agent.sock")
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
  if (process.argv.includes("--agent")) {
    const identity = join(directory, "agent-key")
    await execFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", identity])
    await appendFile(join(directory, "identity.pub"), await readFile(identity + ".pub"))
    agent = spawn("ssh-agent", ["-D", "-a", agentSocket], { stdio: ["ignore", "pipe", "ignore"] })
    await once(agent.stdout, "data", { signal: AbortSignal.timeout(5000) })
    await execFile("ssh-add", [identity], { env: { ...process.env, SSH_AUTH_SOCK: agentSocket } })
  }
  await symlink(join(repository, "node_modules"), join(directory, "node_modules"), "dir")
  const entry = join(directory, "verify.ts")
  const source = path => JSON.stringify(join(repository, path))
  await writeFile(entry, `
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, mkdir, readFile, readdir, readlink, stat, symlink, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { SshConnectionManager } from ${source("electron/ssh/connection-manager.ts")}
import { createConnectionResolver } from ${source("electron/ssh/connection-resolver.ts")}
import { TerminalSessionManager } from ${source("electron/ssh/terminal-session-manager.ts")}
import { JsonHostKeyStore } from ${source("electron/ssh/host-key-store.ts")}
import { hostKeysForHosts } from ${source("electron/storage/config-bundle.ts")}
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
if (process.argv[6] === "agent") {
  const hosts = Array.from({ length: 4 }, (_, i) => ({
    id: "hop" + i, host: "127.0.0.1", port, username, authMethod: "agent",
    ssh: { version: 1, agent: "openssh", jumpHostIds: i ? ["hop" + (i - 1)] : [] }
  }))
  let approve = true
  const routes = new SshConnectionManager({
    resolve: createConnectionResolver({ hosts: { list: async () => hosts }, hostKeys, settings: { get: async () => ({ connectionTimeout: 5 }) } }),
    hostKeys, promptForHostKey: async ({ inspection }) => approve && inspection.status === "unknown" && inspection.fingerprint === fingerprint
  })
  try {
    for (const profile of hosts) {
      const request = { hostId: profile.id, owner }
      assert.equal((await routes.testConnection(request)).status, "reachable")
      const lease = await routes.acquire({ ...request, kind: "terminal" })
      assert.equal(await routes.execOnConnection(lease.connectionId, "printf verified"), "verified")
      if (profile === hosts[0]) {
        await hostKeys.remove(profile.host, port, fingerprint)
        approve = false
        await assert.rejects(routes.acquire({ ...request, kind: "sftp" }), { reason: "host-key-rejected" })
        assert.equal(await routes.execOnConnection(lease.connectionId, "printf alive"), "alive")
        await hostKeys.trust(profile.host, port, fingerprint)
        approve = true
      }
      await routes.release(lease.id)
    }
    const entries = await hostKeys.entries()
    assert.equal(entries.length, 4)
    assert.deepEqual(hostKeysForHosts(hosts, entries), entries)
    process.stdout.write("ROCKER_AGENT=PASS direct,one-hop,two-hop,three-hop,scoped-trust,trust-removal,export-scope\\n")
  } finally { await routes.releaseOwner(owner) }
}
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
  received.set(event.packet.sessionId, ((received.get(event.packet.sessionId) ?? "") + new TextDecoder().decode(event.packet.bytes)).slice(-4096))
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
  if (process.platform === "linux") {
    assert.equal(terminal.connectionIdForSession(firstId), terminal.connectionIdForSession(secondId))
    terminal.write(firstId, first.channelGeneration, "cd /tmp && printf 'ROCKER_%s\\n' 'DIR1'\\n")
    terminal.write(secondId, second.channelGeneration, "cd /var && printf 'ROCKER_%s\\n' 'DIR2'\\n")
    await waitFor(() => received.get(firstId)?.includes("ROCKER_DIR1") && received.get(secondId)?.includes("ROCKER_DIR2"))
    for (const [session, expected] of [[second, "/var"], [first, "/tmp"]]) {
      const path = await terminal.terminalDirectory(session.sessionId, session.channelGeneration)
      assert.equal(path, expected)
      assert.equal((await sftp.list(workspace.workspaceId, path, owner)).path, expected)
    }
  }
  const upload = join(directory, "upload")
  const remote = join(directory, "remote")
  await mkdir(join(upload, "nested"), { recursive: true })
  await mkdir(remote)
  const content = Buffer.from("fixture-content\\0".repeat(4096))
  await writeFile(join(upload, "nested", "payload.bin"), content)
  await writeFile(join(upload, ".hidden"), "hidden fixture")
  await writeFile(join(upload, "report"), "keep")
  await writeFile(join(upload, "report "), "edit")
  const selection = await sftp.selectUpload("files", remote, upload, owner)
  await completed(await sftp.upload(selection.selectionId, false, owner, true))
  const download = join(directory, "download")
  const selected = await sftp.selectDownload("files", join(remote, "upload"), download, owner)
  await completed(await sftp.download(selected.selectionId, false, owner, true))
  const digest = value => createHash("sha256").update(value).digest("hex")
  assert.equal(digest(await readFile(join(remote, "upload", "nested", "payload.bin"))), digest(content))
  assert.equal(digest(await readFile(join(download, "nested", "payload.bin"))), digest(content))
  assert.equal(digest(await readFile(join(upload, "nested", "payload.bin"))), digest(content))
  assert.equal(await readFile(join(download, ".hidden"), "utf8"), "hidden fixture")
  assert.equal(await readFile(join(download, "report"), "utf8"), "keep")
  assert.equal(await readFile(join(download, "report "), "utf8"), "edit")
  const reports = join(remote, "upload")
  await sftp.rename("files", join(reports, "report "), join(reports, "renamed "), owner)
  assert.equal(await readFile(join(reports, "renamed "), "utf8"), "edit")
  await sftp.remove("files", join(reports, "renamed "), "file", owner)
  assert.equal(await readFile(join(reports, "report"), "utf8"), "keep")
  assert.ok(!(await readdir(reports)).includes("renamed "))
  process.stdout.write("ROCKER_SFTP_EXACT_NAMES=PASS upload,download,rename,remove\\n")
  const remoteFile = join(remote, "upload", "nested", "payload.bin")
  const localFile = join(download, "nested", "payload.bin")
  await chmod(remoteFile, 0o640)
  await chmod(localFile, 0o640)
  await writeFile(join(upload, "nested", "payload.bin"), "replacement")
  const changed = await sftp.selectUpload("files", join(remote, "upload", "nested"), join(upload, "nested", "payload.bin"), owner)
  assert.equal((await sftp.upload(changed.selectionId, false, owner)).kind, "overwrite-required")
  await chmod(remoteFile, 0o600)
  const conflict = await sftp.upload(changed.selectionId, true, owner)
  assert.equal(conflict.kind, "started")
  await waitFor(() => sftp.listTransfers(owner).some(task => task.id === conflict.task.id && task.status === "failed" && task.error?.includes("Destination changed")))
  await sftp.dismissTransfer(conflict.task.id, 1, owner)
  assert.equal(digest(await readFile(remoteFile)), digest(content))
  assert.equal((await stat(remoteFile)).mode & 0o777, 0o600)
  await chmod(remoteFile, 0o640)
  const dangling = join(remote, "dangling")
  await symlink("missing", dangling)
  await assert.rejects(sftp.rename("files", remoteFile, dangling, owner), /Remote destination already exists/)
  await assert.rejects(sftp.move("files", remoteFile, dangling, "file", owner), /Remote destination already exists/)
  assert.equal(await readlink(dangling), "missing")
  process.stdout.write("ROCKER_SFTP_CONFLICT=PASS permission-change,dangling-link,source-preserved\\n")
  const replacement = await sftp.selectUpload("files", join(remote, "upload", "nested"), join(upload, "nested", "payload.bin"), owner)
  assert.equal((await sftp.upload(replacement.selectionId, false, owner)).kind, "overwrite-required")
  assert.equal(digest(await readFile(remoteFile)), digest(content))
  await completed(await sftp.upload(replacement.selectionId, true, owner))
  const updated = await sftp.selectDownload("files", remoteFile, localFile, owner)
  assert.equal((await sftp.download(updated.selectionId, false, owner)).kind, "overwrite-required")
  assert.equal(digest(await readFile(localFile)), digest(content))
  await completed(await sftp.download(updated.selectionId, true, owner))
  for (const file of [remoteFile, localFile]) {
    assert.equal(await readFile(file, "utf8"), "replacement")
    assert.equal((await stat(file)).mode & 0o777, 0o640)
    assert.deepEqual(await readdir(join(file, "..")), ["payload.bin"])
  }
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
  if (${mixedMs} || ${stressRounds}) {
    const start = Date.now()
    let rounds = 0
    const rss = []
    let maxTransfers = 0
    while (${stressRounds} ? rounds < ${stressRounds} : Date.now() - start < ${mixedMs}) {
      const n = ++rounds
      terminal.write(second.sessionId, second.channelGeneration, "printf 'MIX_%s_END\\n' '" + n + "'\\n")
      await waitFor(() => received.get(secondId)?.includes("MIX_" + n + "_END"))
      assert.equal(await request(forward.localPort), "forwarding-payload")
      const copy = await sftp.selectDownload("files", remoteFile, localFile, owner)
      await completed(await sftp.download(copy.selectionId, true, owner, true))
      assert.equal(await readFile(localFile, "utf8"), "replacement")
      assert.equal(connections.resourceSnapshot().connections, 2)
      const snapshot = sftp.resourceSnapshot()
      assert.equal(snapshot.selections, 0)
      assert.equal(snapshot.activeTransfers, 0)
      maxTransfers = Math.max(maxTransfers, snapshot.transfers)
      if (Date.now() - start > 65_000) assert.ok(snapshot.transfers < rounds, "Completed tasks were not evicted")
      rss.push(process.memoryUsage().rss)
      if (n % ${stressRounds ? 120 : 6} === 0) process.stdout.write("ROCKER_MIXED_PROGRESS=" + JSON.stringify({
        rounds, elapsed: Date.now() - start, rss: rss.at(-1), transfers: snapshot.transfers
      }) + "\\n")
      await new Promise(resolve => setTimeout(resolve, ${stressRounds ? 125 : 10000}))
    }
    const median = values => values.sort((a,b) => a-b)[Math.floor(values.length / 2)]
    process.stdout.write("ROCKER_MIXED=" + JSON.stringify({ rounds, elapsed: Date.now() - start, maxTransfers,
      baseline: median(rss.slice(12,42)) ?? null, final: median(rss.slice(-30)), peak: Math.max(...rss) }) + "\\n")
  }
  await terminal.close(first.sessionId)
  terminal.write(second.sessionId, second.channelGeneration, "printf 'ROCKER_%s\\n' 'SURVIVES'\\n")
  await waitFor(() => received.get(secondId)?.includes("ROCKER_SURVIVES"))
  if (process.platform === "linux") {
    assert.equal(await terminal.terminalDirectory(secondId, second.channelGeneration), "/var")
    process.stdout.write("ROCKER_OPENSSH_PTY_DIRECTORY=PASS shared-transport,two-directories,sftp-list,surviving-pty\\n")
  }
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
process.stdout.write("ROCKER_OPENSSH_LOCAL=PASS encrypted-key,Host-Key,two-PTY,SFTP-home,directory-upload-download,SHA256,source-preserved,confirmed-overwrite,permissions,rename-delete,PF-service-restart,window-isolation,resource-baseline\\n")
`, "utf8")
  await build({ configFile: false, logLevel: "error", build: { ssr: entry, outDir: directory, emptyOutDir: false, rollupOptions: { output: { entryFileNames: "verify.mjs" } } } })
  const worker = execFile(process.execPath, [join(directory, "verify.mjs"), directory, String(port), username, fingerprint, agent ? "agent" : ""], {
    timeout: 45000 + (stressRounds ? 600000 : mixedMs), env: { ...process.env, SSH_AUTH_SOCK: agentSocket }
  })
  // Let the outer finally retire the isolated daemon and temporary keys on interruption.
  const stop = () => worker.child.kill("SIGTERM")
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  try {
    worker.child.stdout.pipe(process.stdout, { end: false })
    await worker
  } finally {
    process.off("SIGTERM", stop)
    process.off("SIGINT", stop)
  }
  if (process.argv.includes("--electron")) {
    const { verifyElectron } = await import("./verify-electron-local.mjs")
    await verifyElectron({ repository, directory, username, port, fingerprint, agentSocket: agent ? agentSocket : undefined })
  }
} finally {
  if (agent && agent.exitCode === null && agent.signalCode === null) agent.kill("SIGTERM")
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
