import { generateKeyPairSync } from "node:crypto"
import { once } from "node:events"
import { OpenSSHAgent, Server, utils, type SignCallback, type SigningRequestOptions } from "ssh2"
import { expect, it, vi } from "vitest"
import { SshConnectionManager } from "./connection-manager"

// Generate ephemeral PEM fixtures independently of ssh2's OpenSSH key writer.
const fixtureKey = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "sec1", format: "pem" })

it.each(["accepted", "denied", "other-method", "premature"])("handles %s during Agent authentication without guessing MFA", async outcome => {
  const owner = { webContentsId: 12, rendererGeneration: 1 }
  const key = utils.parseKey(fixtureKey())
  if (key instanceof Error) throw key
  const server = new Server({ hostKeys: [fixtureKey()] })
  let signatures = 0
  server.on("connection", client => {
    client.on("authentication", context => {
      if (outcome === "premature" && context.method === "none") return context.reject(["keyboard-interactive"], true)
      if (context.method === "publickey" && context.key.data.equals(key.getPublicSSH())) {
        if (!context.signature) return context.accept()
        if (!context.blob || key.verify(context.blob, context.signature) !== true) return context.reject()
        signatures++
        return context.reject(outcome === "other-method" ? ["password"] : ["keyboard-interactive"], outcome !== "denied")
      }
      if (context.method !== "keyboard-interactive") return context.reject(["publickey"])
      context.prompt([{ prompt: "Code", echo: false }], answers => {
        if (outcome === "accepted" && answers[0] === "test-code") context.accept()
        else context.reject()
      })
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing fixture address")
  const prompt = vi.fn(async () => ["test-code"])
  const manager = new SshConnectionManager({
    resolve: async () => ({ host: "127.0.0.1", port: address.port, username: "test", authMethod: "agent",
      agent: process.platform === "win32" ? "\\\\.\\pipe\\rocker-test" : "/rocker-test", interactive: "after-primary",
      readyTimeoutMs: 2000, securityContextKey: "test" }),
    inspectHostKey: async (_, fingerprint) => ({ status: "match", fingerprint }),
    promptForHostKey: async () => false, promptForAuth: prompt
  })
  try {
    vi.spyOn(OpenSSHAgent.prototype, "getIdentities").mockImplementation(done => done(null, [key]))
    vi.spyOn(OpenSSHAgent.prototype, "sign").mockImplementation((_key, data, options?: SigningRequestOptions | SignCallback, cb?: SignCallback) => {
      const done = typeof options === "function" ? options : cb
      done?.(null, key.sign(data))
      return true
    })
    const result = await manager.testConnection({ owner, hostId: "fixture" })
    expect(signatures).toBe(outcome === "premature" ? 0 : 1)
    expect(prompt).toHaveBeenCalledTimes(outcome === "accepted" ? 1 : 0)
    expect(result).toMatchObject(outcome === "accepted" ? { status: "reachable" } : { status: "failed", reason: "authentication" })
  } finally {
    vi.restoreAllMocks()
    await manager.releaseOwner(owner)
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
