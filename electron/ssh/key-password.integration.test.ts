import { generateKeyPairSync } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server, utils } from "ssh2"
import { expect, it, vi } from "vitest"
import { SshConnectionManager } from "./connection-manager"
import type { AuthPromptHandler } from "./auth-prompts"

const owner = { webContentsId: 42, rendererGeneration: 1 }
const fixtureKey = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" })
const privateKey = fixtureKey()
const hostKey = fixtureKey()

it.for(["accepted", "rejected", "missing", "invalid", "password-only", "key-only", "cancel", "wrong-password", "untrusted", "mfa", "partial", "saved", "expired", "declined", "empty"])(
  "uses a private key first and limits interactive password fallback: %s", async (scenario, { onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), "rocker-key-first-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const identityFile = join(dir, "key")
    const key = utils.parseKey(privateKey)
    if (key instanceof Error) throw key
    if (scenario !== "missing") await writeFile(identityFile, scenario === "invalid" ? "invalid" : privateKey, { mode: 0o600 })
    const methods: string[] = []
    const server = new Server({ hostKeys: [hostKey] }, client => {
      client.on("error", () => { /* A rejected host key ends the handshake. */ })
      client.on("authentication", ctx => {
        methods.push(ctx.method)
        if (ctx.method === "none") {
          if (scenario === "password-only") return ctx.reject(["password"])
          if (scenario === "key-only") return ctx.reject(["publickey"])
          return ctx.reject(["publickey", "password"])
        }
        if (ctx.method === "publickey" && ctx.key.data.equals(key.getPublicSSH())) {
          if (!ctx.signature) return ctx.accept()
          if (!ctx.blob || key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject()
          if (scenario === "accepted") return ctx.accept()
          if (scenario === "mfa") return ctx.reject(["keyboard-interactive", "password"], true)
          if (scenario === "partial") return ctx.reject(["password"], true)
          return ctx.reject(scenario === "key-only" ? ["publickey"] : ["publickey", "password"])
        }
        if (ctx.method === "keyboard-interactive" && scenario === "mfa") {
          return ctx.prompt([{ prompt: "Code", echo: false }], answers => answers[0] === "code" ? ctx.accept() : ctx.reject())
        }
        if (ctx.method === "password" && ctx.password === "fixture-password") return ctx.accept()
        ctx.reject(["password"])
      })
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Missing fixture address")
    const enhanced = ['saved','expired','declined','empty'].includes(scenario)
    const fallbackLogin = { load: vi.fn(async () => scenario === 'empty' ? undefined : scenario === 'expired' ? 'old' : 'fixture-password'), stage: vi.fn() }
    const ask = vi.fn<AuthPromptHandler>(async (_, question) => {
      if (scenario === 'declined') throw new Error('Cancelled')
      if (question.purpose === 'confirm-password') return []
      if (scenario === "cancel") throw new Error("Cancelled")
      if (scenario === "mfa") return ["code"]
      return [scenario === "wrong-password" ? "wrong" : "fixture-password"]
    })
    const manager = new SshConnectionManager({
      resolve: async () => ({ host: "127.0.0.1", port: address.port, username: "fixture", authMethod: "privateKey",
        identityFile, fallbackLogin: enhanced ? fallbackLogin : undefined, interactive: scenario === "mfa" ? "after-primary" : undefined, readyTimeoutMs: 3000, securityContextKey: "fixture" }),
      inspectHostKey: async (_, fingerprint) => scenario === "untrusted" ? { status: "unknown", fingerprint } : { status: "match", fingerprint },
      promptForHostKey: async () => false, promptForAuth: ask
    })
    try {
      const request = manager.acquire({ owner, hostId: "test", kind: "terminal" })
      const reason = scenario === "untrusted" ? "host-key-rejected" : scenario === "cancel" || scenario === 'declined' ? "cancelled"
        : ["wrong-password", "key-only", "partial"].includes(scenario) ? "authentication" : undefined
      if (reason) await expect(request).rejects.toMatchObject({ reason })
      else await manager.release((await request).id)
      if (enhanced) {
        const retry = scenario === 'expired' || scenario === 'empty'
        expect(ask.mock.calls.map(call => call[1].purpose)).toEqual(['confirm-password', ...(retry ? [scenario === 'empty' ? 'new-password':'replace-password'] : [])])
        expect(fallbackLogin.load).toHaveBeenCalledTimes(scenario === 'declined' ? 0 : 1)
        expect(methods.filter(method => method === 'password')).toHaveLength(scenario === 'declined' ? 0 : scenario === 'expired' ? 2 : 1)
        expect(fallbackLogin.stage).toHaveBeenCalledTimes(retry ? 1 : 0)
        expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0 })
        return
      }
      const fallback = ["rejected", "missing", "invalid", "password-only", "cancel", "wrong-password"].includes(scenario)
      expect(ask).toHaveBeenCalledTimes(fallback || scenario === "mfa" ? 1 : 0)
      if (fallback) expect(ask.mock.calls[0][1]).toMatchObject({ purpose: "key-password-fallback",
        target: `fixture@127.0.0.1:${address.port}`, prompts: [{ prompt: "Password", echo: false }] })
      if (scenario === "mfa") expect(ask.mock.calls[0][1].purpose).toBeUndefined()
      if (scenario === "untrusted") expect(methods).toEqual([])
      else if (["missing", "invalid", "password-only"].includes(scenario)) expect(methods).toEqual(["none", "password"])
      else expect(methods.slice(0, 3)).toEqual(["none", "publickey", "publickey"])
      expect(methods.filter(method => method === "password")).toHaveLength(fallback && scenario !== "cancel" ? 1 : 0)
      expect(manager.resourceSnapshot()).toMatchObject({ connections: 0, leases: 0 })
    } finally {
      await manager.releaseOwner(owner)
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
