import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, mkdir, open as openFile, readdir, rename, rm, rmdir, stat, unlink, writeFile, type FileHandle } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import { connect, type Socket } from "node:net"
import ssh2, { type Server, type AuthContext, type PseudoTtyInfo, type SFTPWrapper, type ServerChannel, type Session, type WindowChangeInfo } from "ssh2"

export const TEST_USERNAME = "rocker-test"
export const TEST_PASSWORD = "rocker-password"

export interface SshTestServerOptions {
  advertisePassword?: boolean
  jumpPort?: number
  challenge?: "only" | "mfa"
  username?: string
  password?: string
  welcome?: string
  onPtyResize?: (info: WindowChangeInfo) => void
  sftpFiles?: Record<string, string>
  sftpHome?: string
  sftpWriteDelayMs?: number
  sftpWriteBarrier?: SftpWriteBarrier
  execOutput?: string
  onExec?: (command: string, channel: ServerChannel) => void
  forwardingMode?: () => "reject" | "echo"
}

export interface SshResourceSnapshot {
  clients: number
  sessions: number
  shells: number
  forwards: number
  sftpChannels: number
  sftpHandles: number
  sftpWritesWaiting: number
}

interface DeferredSignal {
  promise: Promise<void>
  resolve(): void
  isResolved(): boolean
}

interface SftpWriteGate {
  reached: DeferredSignal
  released: DeferredSignal
  entered: boolean
}

export class SftpWriteBarrier {
  private readonly gates = new Map<string, SftpWriteGate>()

  public hold(remotePath: string): void {
    this.gates.set(remotePath, { reached: deferredSignal(), released: deferredSignal(), entered: false })
  }

  public waitUntilReached(remotePath: string): Promise<void> {
    const gate = this.gates.get(remotePath)
    if (!gate) throw new Error(`No SFTP write barrier is configured for ${remotePath}`)
    return gate.reached.promise
  }

  public isWaiting(remotePath: string): boolean {
    const gate = this.gates.get(remotePath)
    return gate?.entered === true && !gate.released.isResolved()
  }

  public release(remotePath: string): void {
    this.gates.get(remotePath)?.released.resolve()
  }

  public releaseAll(): void {
    for (const gate of this.gates.values()) gate.released.resolve()
  }

  public async pause(remotePath: string, signal: AbortSignal): Promise<void> {
    const gate = this.gates.get(remotePath) ?? (/^\/\.rocker-[a-f0-9-]{36}\.part$/.test(remotePath) ? this.gates.get("/.rocker-*.part") : undefined)
    if (!gate) return
    if (!gate.entered) {
      gate.entered = true
      gate.reached.resolve()
    }
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const finish = (): void => { signal.removeEventListener("abort", finish); resolve() }
      signal.addEventListener("abort", finish, { once: true })
      void gate.released.promise.then(finish)
    })
  }
}

export interface SshTestServer {
  readonly port: number
  readonly server: Server
  readonly connectionCount: number
  readonly ptyRequests: PseudoTtyInfo[]
  readonly ptyResizes: WindowChangeInfo[]
  readonly pendingShellCount: number
  close(): Promise<void>
  holdAuthentication(): void
  releaseAuthentication(): void
  holdNextShell(): void
  releaseNextShell(): void
  setKeepaliveResponse(enabled: boolean): void
  resourceSnapshot(): SshResourceSnapshot
  dropTransports(): void
  resizePty(cols: number, rows: number): void
}

export async function createSshTestServer(options: SshTestServerOptions = {}): Promise<SshTestServer> {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const hostKey = privateKey.export({ type: "pkcs1", format: "pem" })
  const server = new ssh2.Server({ hostKeys: [hostKey] })
  const sftpRoot = await mkdtemp(join(tmpdir(), "rocker-sftp-"))
  await mkdir(join(sftpRoot, "docs"), { recursive: true })
  await writeFile(join(sftpRoot, "README.txt"), "Rocker SFTP fixture\n", "utf8")
  for (const [remotePath, contents] of Object.entries(options.sftpFiles ?? {})) {
    const localPath = fixturePath(sftpRoot, remotePath)
    await mkdir(join(localPath, ".."), { recursive: true })
    await writeFile(localPath, contents, "utf8")
  }
  const sockets = new Set<Socket>()
  const activeClients = new Set<object>()
  const activeSessions = new Set<Session>()
  const activeShells = new Set<ServerChannel>()
  const activeForwards = new Set<ServerChannel>()
  const activeSftpChannels = new Set<SFTPWrapper>()
  const sftpResources = { handles: 0, writesWaiting: 0, cleanupErrors: [] as unknown[] }
  const ptyRequests: PseudoTtyInfo[] = []
  const ptyResizes: WindowChangeInfo[] = []
  const pendingAuthentications: AuthContext[] = []
  const pendingShells: Array<{ accept: () => void; reject: () => void }> = []
  let connectionCount = 0
  let authenticationHeld = false
  let shellHoldCount = 0
  let keepaliveResponse = true
  let listeningPort = 0

  server.on("connection", (connection) => {
    connectionCount += 1
    activeClients.add(connection)
    const connectionSessions = new Set<Session>()
    const connectionShells = new Set<ServerChannel>()
    const connectionForwards = new Set<ServerChannel>()
    connection.once("close", () => {
      activeClients.delete(connection)
      for (const session of connectionSessions) activeSessions.delete(session)
      for (const channel of connectionShells) activeShells.delete(channel)
      for (const channel of connectionForwards) activeForwards.delete(channel)
    })
    const protocol = (connection as unknown as { _protocol?: { _handlers?: Record<string, (...args: unknown[]) => void> } })._protocol
    const globalRequest = protocol?._handlers?.GLOBAL_REQUEST
    if (protocol?._handlers && globalRequest) {
      protocol._handlers.GLOBAL_REQUEST = (proto, name, wantReply, data) => {
        if (name === "keepalive@openssh.com" && !keepaliveResponse) return
        globalRequest(proto, name, wantReply, data)
      }
    }
    const socket = (connection as unknown as { _sock?: Socket })._sock
    if (socket) {
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
    }
    let passedPassword = options.challenge === "only"
    connection.on("authentication", (context) => {
      if (options.challenge) {
        if (context.method === "password" && context.password === TEST_PASSWORD) passedPassword = true
        if (!passedPassword) return context.reject(["password"])
        if (context.method !== "keyboard-interactive") return context.reject(["keyboard-interactive"], context.method === "password")
        return context.prompt([{ prompt: "Account", echo: true }, { prompt: "Code", echo: false }], "Fixture", answers => {
          if (answers[0] !== TEST_USERNAME || answers[1] !== "fixture-code") return context.reject()
          context.prompt([{ prompt: "Second round", echo: false }], values => values[0] === "done" ? context.accept() : context.reject())
        })
      }
      const authenticate = (): void => {
        if (context.method === "password" && context.username === (options.username ?? TEST_USERNAME) && context.password === (options.password ?? TEST_PASSWORD)) context.accept()
        else context.reject(options.advertisePassword ? ['password'] : undefined)
      }
      if (authenticationHeld) pendingAuthentications.push(context)
      else authenticate()
    })
    connection.on("tcpip", (accept, reject, _details) => {
      if (options.jumpPort) {
        if (_details.destPort !== options.jumpPort || _details.destIP !== "127.0.0.1") return reject()
        const upstream = connect(options.jumpPort, "127.0.0.1")
        upstream.once("error", reject)
        upstream.once("connect", () => {
          upstream.removeListener("error", reject)
          const channel = accept()
          channel.on("error", () => upstream.destroy())
          channel.on("close", () => upstream.destroy())
          upstream.on("error", () => channel.destroy())
          upstream.on("close", () => channel.destroy())
          channel.pipe(upstream).pipe(channel)
        })
        return
      }
      const mode = options.forwardingMode?.()
      if (mode === "reject") {
        reject()
        return
      }
      const channel = accept()
      if (mode === "echo") channel.on("data", (data: Buffer) => channel.write(data))
      activeForwards.add(channel)
      connectionForwards.add(channel)
      channel.once("close", () => {
        activeForwards.delete(channel)
        connectionForwards.delete(channel)
      })
    })
    connection.on("session", (accept, reject) => {
      const session = accept() as Session
      activeSessions.add(session)
      connectionSessions.add(session)
      session.once("close", () => {
        activeSessions.delete(session)
        connectionSessions.delete(session)
      })
      session.on("pty", (ptyAccept, _ptyReject, info) => {
        ptyRequests.push(info)
        ptyAccept()
      })
      session.on("window-change", (...args: unknown[]) => {
        const info = (args.length === 1 ? args[0] : args[2]) as WindowChangeInfo
        ptyResizes.push(info)
        options.onPtyResize?.(info)
      })
      session.on("shell", (shellAccept, shellReject) => {
        const openShell = (): void => {
          const channel = shellAccept()
          activeShells.add(channel)
          connectionShells.add(channel)
          channel.once("close", () => {
            activeShells.delete(channel)
            connectionShells.delete(channel)
          })
          if (options.welcome !== undefined) channel.write(options.welcome)
          channel.on("data", (data: Buffer) => {
            const text = data.toString("utf8")
            if (text.length > 0) channel.write(`echo: ${text}`)
          })
        }
        if (shellHoldCount > 0) {
          shellHoldCount -= 1
          pendingShells.push({ accept: openShell, reject: shellReject })
        } else {
          openShell()
        }
      })
      session.on("exec", (execAccept, _reject, info) => {
        const channel = execAccept()
        activeShells.add(channel)
        connectionShells.add(channel)
        channel.once("close", () => {
          activeShells.delete(channel)
          connectionShells.delete(channel)
        })
        if (options.onExec) { options.onExec(info.command, channel); return }
        channel.write(options.execOutput ?? "ok\n")
        queueMicrotask(() => {
          channel.exit(0)
          channel.end()
          channel.close()
          // ssh2 keeps server-side exec streams half-open until the client
          // acknowledges the close. The command itself is complete once EOF
          // has been sent, so stop counting it as an active fixture resource.
          activeShells.delete(channel)
          connectionShells.delete(channel)
        })
      })
      session.on("sftp", (sftpAccept, sftpReject) => {
        try {
          const sftp = sftpAccept()
          activeSftpChannels.add(sftp)
          sftp.once("close", () => activeSftpChannels.delete(sftp))
          installSftpFixture(sftp, sftpRoot, options.sftpHome, options.sftpWriteDelayMs, options.sftpWriteBarrier, sftpResources)
        } catch {
          sftpReject()
        }
      })
      void reject
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address && typeof address === "object") listeningPort = address.port
      resolve()
    })
  })

  return {
    get port() { return listeningPort },
    server,
    get connectionCount() { return connectionCount },
    ptyRequests,
    ptyResizes,
    get pendingShellCount() { return pendingShells.length },
    holdAuthentication() {
      authenticationHeld = true
    },
    releaseAuthentication() {
      authenticationHeld = false
      for (const context of pendingAuthentications.splice(0)) {
        if (context.method === "password" && context.username === (options.username ?? TEST_USERNAME) && context.password === (options.password ?? TEST_PASSWORD)) context.accept()
        else context.reject()
      }
    },
    holdNextShell() {
      shellHoldCount += 1
    },
    releaseNextShell() {
      pendingShells.shift()?.accept()
    },
    setKeepaliveResponse(enabled) {
      keepaliveResponse = enabled
    },
    resourceSnapshot() {
      return {
        clients: activeClients.size,
        sessions: activeSessions.size,
        shells: activeShells.size,
        forwards: activeForwards.size,
        sftpChannels: activeSftpChannels.size,
        sftpHandles: sftpResources.handles,
        sftpWritesWaiting: sftpResources.writesWaiting
      }
    },
    resizePty(cols, rows) {
      const info = { cols, rows, width: 0, height: 0 }
      ptyResizes.push(info)
      options.onPtyResize?.(info)
    },
    dropTransports() {
      for (const socket of sockets) socket.destroy()
    },
    async close() {
      options.sftpWriteBarrier?.releaseAll()
      authenticationHeld = false
      for (const context of pendingAuthentications.splice(0)) context.reject()
      shellHoldCount = 0
      for (const pending of pendingShells.splice(0)) pending.reject()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => {
        if (server.address() === null) return resolve()
        server.close(() => resolve())
      })
      const cleanupDeadline = Date.now() + 1_500
      while (sockets.size > 0 || activeSftpChannels.size > 0 || sftpResources.handles > 0 || sftpResources.writesWaiting > 0) {
        if (Date.now() >= cleanupDeadline) {
          throw new Error(`SSH fixture cleanup timed out: sockets=${sockets.size}, SFTP channels=${activeSftpChannels.size}, handles=${sftpResources.handles}, writes=${sftpResources.writesWaiting}`)
        }
        await new Promise((resolve) => setImmediate(resolve))
      }
      for (const channel of [...activeShells, ...activeForwards]) channel.close()
      activeClients.clear()
      activeSessions.clear()
      activeShells.clear()
      activeForwards.clear()
      await rm(sftpRoot, { recursive: true, force: true })
      if (sftpResources.cleanupErrors.length > 0) throw new AggregateError(sftpResources.cleanupErrors, "SFTP fixture handle cleanup failed")
    }
  }
}

const SFTP_OPEN_WRITE = 0x00000002
const SFTP_OPEN_APPEND = 0x00000004
const SFTP_OPEN_CREAT = 0x00000008
const SFTP_OPEN_TRUNC = 0x00000010
const SFTP_OPEN_EXCL = 0x00000020
const SFTP_STATUS_OK = 0
const SFTP_STATUS_EOF = 1
const SFTP_STATUS_NO_SUCH_FILE = 2
const SFTP_STATUS_PERMISSION_DENIED = 3
const SFTP_STATUS_FAILURE = 4

type FixtureHandle =
  | { kind: "file"; file: FileHandle; remotePath: string }
  | { kind: "directory"; path: string; entries: string[]; index: number }

function installSftpFixture(
  sftp: SFTPWrapper,
  root: string,
  home = "/",
  writeDelayMs = 0,
  writeBarrier?: SftpWriteBarrier,
  resources = { handles: 0, writesWaiting: 0, cleanupErrors: [] as unknown[] }
): void {
  const handles = new Map<string, FixtureHandle>()
  const closed = new AbortController()
  let nextHandle = 1
  const allocateHandle = (handle: FixtureHandle): Buffer => {
    const value = Buffer.from(`rocker-${nextHandle++}`)
    handles.set(value.toString("hex"), handle)
    resources.handles += 1
    return value
  }
  const readHandle = (value: Buffer): FixtureHandle | undefined => handles.get(value.toString("hex"))
  const removeHandle = (value: Buffer): FixtureHandle | undefined => {
    const key = value.toString("hex")
    const handle = handles.get(key)
    if (handle) {
      handles.delete(key)
    }
    return handle
  }

  const releaseHandle = async (handle: FixtureHandle): Promise<void> => {
    try { if (handle.kind === "file") await handle.file.close() }
    finally { resources.handles -= 1 }
  }
  const closeHandles = (): void => {
    // ssh2's server SFTP wrapper leaves the close acknowledgement to its owner.
    sftp.end()
    closed.abort()
    for (const key of [...handles.keys()]) {
      const handle = handles.get(key)
      if (!handle) continue
      handles.delete(key)
      void releaseHandle(handle).catch((error: unknown) => resources.cleanupErrors.push(error))
    }
  }
  sftp.once("end", closeHandles)
  sftp.once("close", closeHandles)

  sftp.on("REALPATH", (id: number, remotePath: string) => {
    void Promise.resolve().then(() => {
      const normalized = remotePath === "." ? home : normalizeFixtureRemotePath(remotePath)
      sftp.name(id, [{ filename: normalized, longname: normalized, attrs: emptySftpAttributes() }])
    }).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("STAT", (id: number, remotePath: string) => {
    void respondWithStats(sftp, id, fixturePath(root, remotePath))
  })
  sftp.on("LSTAT", (id: number, remotePath: string) => {
    void respondWithStats(sftp, id, fixturePath(root, remotePath))
  })
  sftp.on("OPENDIR", (id: number, remotePath: string) => {
    void readdir(fixturePath(root, remotePath)).then((entries) => {
      if (closed.signal.aborted) return
      sftp.handle(id, allocateHandle({ kind: "directory", path: fixturePath(root, remotePath), entries, index: 0 }))
    }).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("READDIR", (id: number, rawHandle: Buffer) => {
    const handle = readHandle(rawHandle)
    if (!handle || handle.kind !== "directory") {
      sftp.status(id, SFTP_STATUS_FAILURE, "Invalid directory handle")
      return
    }
    const entries = handle.entries.slice(handle.index, handle.index + 64)
    handle.index += entries.length
    if (entries.length === 0) {
      sftp.status(id, SFTP_STATUS_EOF)
      return
    }
    void Promise.all(entries.map(async (entry) => {
      const entryPath = join(handle.path, entry)
      const attributes = await stat(entryPath)
      return { filename: entry, longname: entry, attrs: toSftpAttributes(attributes) }
    })).then((values) => sftp.name(id, values)).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("OPEN", (id: number, remotePath: string, flags: number) => {
    const localPath = fixturePath(root, remotePath)
    void openFile(localPath, openFlags(flags)).then((file) => {
      if (closed.signal.aborted) return file.close()
      sftp.handle(id, allocateHandle({ kind: "file", file, remotePath }))
    }).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("READ", (id: number, rawHandle: Buffer, offset: number, length: number) => {
    const handle = readHandle(rawHandle)
    if (!handle || handle.kind !== "file") {
      sftp.status(id, SFTP_STATUS_FAILURE, "Invalid file handle")
      return
    }
    const buffer = Buffer.alloc(length)
    void handle.file.read(buffer, 0, length, offset).then(({ bytesRead }) => {
      if (bytesRead === 0) sftp.status(id, SFTP_STATUS_EOF)
      else sftp.data(id, buffer.subarray(0, bytesRead))
    }).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("WRITE", (id: number, rawHandle: Buffer, offset: number, data: Buffer) => {
    const handle = readHandle(rawHandle)
    if (!handle || handle.kind !== "file") {
      sftp.status(id, SFTP_STATUS_FAILURE, "Invalid file handle")
      return
    }
    void (async (): Promise<void> => {
      if (writeDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, writeDelayMs))
      }
      await handle.file.write(data, 0, data.length, offset)
      resources.writesWaiting += 1
      try {
        const target = handle.remotePath.replace(/\/\.rocker-[0-9a-f-]{36}-(.+)\.part$/, "/$1")
        await writeBarrier?.pause(target, closed.signal)
      } finally {
        resources.writesWaiting = Math.max(0, resources.writesWaiting - 1)
      }
      if (!closed.signal.aborted) sftp.status(id, SFTP_STATUS_OK)
    })().catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("CLOSE", (id: number, rawHandle: Buffer) => {
    const handle = removeHandle(rawHandle)
    if (!handle) {
      sftp.status(id, SFTP_STATUS_FAILURE, "Invalid handle")
      return
    }
    if (handle.kind === "directory") {
      resources.handles -= 1
      sftp.status(id, SFTP_STATUS_OK)
      return
    }
    void releaseHandle(handle).then(() => sftp.status(id, SFTP_STATUS_OK)).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("REMOVE", (id: number, remotePath: string) => {
    void unlink(fixturePath(root, remotePath)).then(() => sftp.status(id, SFTP_STATUS_OK)).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("MKDIR", (id: number, remotePath: string) => {
    void mkdir(fixturePath(root, remotePath)).then(() => sftp.status(id, SFTP_STATUS_OK)).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("RMDIR", (id: number, remotePath: string) => {
    void rmdir(fixturePath(root, remotePath)).then(() => sftp.status(id, SFTP_STATUS_OK)).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
  sftp.on("RENAME", (id: number, oldPath: string, newPath: string) => {
    void rename(fixturePath(root, oldPath), fixturePath(root, newPath)).then(() => sftp.status(id, SFTP_STATUS_OK)).catch((error: unknown) => sendSftpError(sftp, id, error))
  })
}

function deferredSignal(): DeferredSignal {
  let resolvePromise!: () => void
  const promise = new Promise<void>((resolve) => { resolvePromise = resolve })
  let resolved = false
  return {
    promise,
    resolve() {
      if (resolved) return
      resolved = true
      resolvePromise()
    },
    isResolved: () => resolved
  }
}

async function respondWithStats(sftp: SFTPWrapper, id: number, localPath: string): Promise<void> {
  try {
    const attributes = await stat(localPath)
    sftp.attrs(id, toSftpAttributes(attributes))
  } catch (error) {
    sendSftpError(sftp, id, error)
  }
}

function openFlags(flags: number): string {
  const write = (flags & SFTP_OPEN_WRITE) !== 0
  const append = (flags & SFTP_OPEN_APPEND) !== 0
  const create = (flags & SFTP_OPEN_CREAT) !== 0
  const truncate = (flags & SFTP_OPEN_TRUNC) !== 0
  const exclusive = (flags & SFTP_OPEN_EXCL) !== 0
  if (!write) return "r"
  if (append && exclusive) return "ax"
  if (append) return create ? "a" : "a+"
  if (truncate && exclusive) return "wx"
  if (truncate || create) return "w"
  return "r+"
}

function toSftpAttributes(value: { mode: number; uid: number; gid: number; size: number; atimeMs: number; mtimeMs: number }): { mode: number; uid: number; gid: number; size: number; atime: number; mtime: number } {
  return {
    mode: value.mode,
    uid: value.uid,
    gid: value.gid,
    size: value.size,
    atime: Math.floor(value.atimeMs / 1_000),
    mtime: Math.floor(value.mtimeMs / 1_000)
  }
}

function emptySftpAttributes(): { mode: number; uid: number; gid: number; size: number; atime: number; mtime: number } {
  return { mode: 0, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 }
}

function sendSftpError(sftp: SFTPWrapper, id: number, error: unknown): void {
  const code = errorCode(error)
  sftp.status(id, code, error instanceof Error ? error.message : "SFTP operation failed")
}

function errorCode(error: unknown): number {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code
    if (code === "ENOENT") return SFTP_STATUS_NO_SUCH_FILE
    if (code === "EACCES" || code === "EPERM") return SFTP_STATUS_PERMISSION_DENIED
  }
  return SFTP_STATUS_FAILURE
}

function normalizeFixtureRemotePath(value: string): string {
  const normalized = posix.resolve("/", value)
  return normalized === "/" ? "/" : normalized.replace(/\/$/, "")
}

function fixturePath(root: string, remotePath: string): string {
  const normalized = normalizeFixtureRemotePath(remotePath)
  return normalized === "/" ? root : join(root, normalized.slice(1))
}
