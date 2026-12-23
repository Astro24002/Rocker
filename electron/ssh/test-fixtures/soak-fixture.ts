import { fork } from "node:child_process"
import { once } from "node:events"
import { resolve } from "node:path"
import { createSshTestServer, type SshResourceSnapshot } from "./ssh-server"

interface Observation {
  port: number
  resources: SshResourceSnapshot
  ptyRequests: number
  ptyResizes: number
  pid?: number
  memory?: NodeJS.MemoryUsage
}

export interface SoakFixture {
  port: number
  reset(): void | Promise<void>
  dropTransports(): void | Promise<void>
  snapshot(): Observation | Promise<Observation>
  close(): Promise<Observation>
}

export async function createSoakFixture(isolate: boolean): Promise<SoakFixture> {
  if (isolate) return isolatedFixture()
  const server = await createSshTestServer()
  const snapshot = () => ({
    port: server.port, resources: server.resourceSnapshot(),
    ptyRequests: server.ptyRequests.length, ptyResizes: server.ptyResizes.length
  })
  return {
    port: server.port, snapshot,
    reset() { server.ptyRequests.length = 0; server.ptyResizes.length = 0 },
    dropTransports: () => server.dropTransports(),
    async close() { await server.close(); return snapshot() }
  }
}

async function isolatedFixture(): Promise<SoakFixture> {
  const child = fork(resolve("scripts/soak-fixture.mjs"), [], { execArgv: [] })
  const stopped = new AbortController()
  child.once("exit", () => stopped.abort())
  child.once("error", () => stopped.abort())

  // Requests are serialized by the cycle. A lost reply must never be reused in the next cycle.
  async function request(command: "snapshot" | "reset" | "drop" | "close"): Promise<Observation> {
    if (!child.connected) throw new Error("SSH fixture process disconnected")
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(10_000)])
    try {
      const reply = once(child, "message", { signal })
      child.send(command)
      const [sample] = await reply
      if (sample?.pid !== child.pid || !(sample?.memory?.rss > 0)) throw new Error("Invalid fixture sample")
      return sample
    } catch (error) {
      child.kill()
      throw error
    }
  }

  const { port } = await request("snapshot")
  return {
    port,
    async reset() { await request("reset") },
    async dropTransports() { await request("drop") },
    snapshot: () => request("snapshot"),
    async close() {
      const sample = await request("close")
      try {
        const ended = once(child, "exit", { signal: AbortSignal.timeout(5000) })
        child.disconnect()
        const [code] = await ended
        if (code !== 0) throw new Error("SSH fixture exited abnormally")
        return sample
      } finally {
        if (child.exitCode === null) child.kill()
      }
    }
  }
}
