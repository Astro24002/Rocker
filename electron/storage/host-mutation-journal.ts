import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

const stores = ["rocker.json", "forwarding.json", "credentials.json", "vault.json"] as const
type Store = typeof stores[number]
const files = stores.flatMap(name => [name, `${name}.bak`])

function digest(bytes: Buffer | undefined): string | null {
  return bytes ? createHash("sha256").update(bytes).digest("hex") : null
}

async function readOptional(path: string): Promise<Buffer | undefined> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return undefined
  if (!info.isFile()) throw new Error("Invalid host storage file")
  return readFile(path)
}

// Called only under the application mutation queue, or before registering IPC.
// The marker contains file indexes and hashes, never decrypted credentials or user paths.
export class HostMutationJournal {
  private readonly directory: string
  private readonly marker: string
  private blocked = false

  constructor(private readonly root: string) {
    this.directory = join(root, ".host-change")
    this.marker = join(this.directory, "pending.json")
  }

  public assertReady(): void {
    if (this.blocked) throw new Error("Host storage recovery required; restart Rocker")
  }

  public async run(selected: Store[], operation: () => Promise<void>): Promise<void> {
    this.assertReady()
    await this.prepare(selected)
    try {
      await operation()
      // Removing the marker commits all stores. Cleanup must not turn success into failure.
      await unlink(this.marker)
    } catch (error) {
      try {
        await this.recover()
      } catch {
        this.blocked = true
        throw new Error("Host storage recovery required; restart Rocker")
      }
      throw error
    }
    await this.cleanup()
  }

  private async prepare(selected: Store[]): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    if (!(await lstat(this.directory)).isDirectory() || await readOptional(this.marker)) {
      throw new Error("Host storage recovery required; restart Rocker")
    }
    const hashes: Record<string, string | null> = {}
    try {
      for (const name of new Set<Store>(["rocker.json", ...selected])) {
        for (const file of [name, `${name}.bak`]) {
          const index = files.indexOf(file)
          const bytes = await readOptional(join(this.root, file))
          hashes[index] = digest(bytes)
          if (bytes) await this.write(this.snapshot(index), bytes)
        }
      }
      await this.write(this.marker, Buffer.from(JSON.stringify({ version: 1, hashes })))
    } catch {
      await this.cleanup()
      throw new Error("Host storage backup failed")
    }
  }

  public async recover(): Promise<void> {
    const directory = await lstat(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!directory) return
    if (!directory.isDirectory()) throw new Error("Invalid host recovery directory")
    const marker = await readOptional(this.marker)
    if (marker) {
      const { version, hashes } = JSON.parse(marker.toString("utf8"))
      if (version !== 1 || !hashes || typeof hashes !== "object" || Array.isArray(hashes) || !("0" in hashes) || !("1" in hashes)) {
        throw new Error("Invalid host recovery marker")
      }
      const restore = new Map<string, Buffer | undefined>()
      for (const [key, expected] of Object.entries(hashes)) {
        const index = Number(key)
        if (!Number.isInteger(index) || String(index) !== key || !files[index] || !Object.hasOwn(hashes, index ^ 1)) {
          throw new Error("Invalid host recovery entry")
        }
        const bytes = expected === null ? undefined : await readOptional(this.snapshot(index))
        if (digest(bytes) !== expected) throw new Error("Host recovery backup is incomplete")
        const path = join(this.root, files[index])
        if (digest(await readOptional(path)) !== expected) restore.set(path, bytes)
      }
      // Validate the entire snapshot before restoring anything. A second interruption is retryable.
      for (const [path, bytes] of restore) {
        if (bytes) await this.write(path, bytes)
        else await unlink(path)
      }
      await unlink(this.marker)
    }
    await this.cleanup()
    this.blocked = false
  }

  private snapshot(index: number): string { return join(this.directory, `${index}.snapshot`) }

  private async write(path: string, bytes: Buffer): Promise<void> {
    const tmp = join(this.directory, `${randomUUID()}.tmp`)
    try {
      await writeFile(tmp, bytes, { mode: 0o600, flag: "wx", flush: true })
      await rename(tmp, path)
    } finally {
      await unlink(tmp).catch(() => undefined)
    }
  }

  private async cleanup(): Promise<void> {
    await Promise.allSettled(files.map((_, index) => unlink(this.snapshot(index))))
  }
}
