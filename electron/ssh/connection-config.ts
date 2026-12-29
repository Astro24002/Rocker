import { readFile } from "node:fs/promises"
import ssh2, { type ConnectConfig, type NextAuthHandler, type ParsedKey } from "ssh2"
import { MfaAgent } from "./agent-mfa"
import { ConnectionFailureError } from "./types"
import type { ResolvedConnectionRequest, SshConnectionManagerOptions, KeepalivePolicy } from "./connection-contract"
import type { ConnectionRecord } from "./connection-record"
import { HostKeyVerifier } from "./host-key-verifier"

export class HandshakeBudget {
  remaining = 120_000
  private timer?: ReturnType<typeof setTimeout>
  private started = 0

  constructor(readonly signal: AbortSignal, private networkMs: number, private fail: (error: Error) => void) {
    signal.addEventListener("abort", this.stop, { once: true })
    this.resume()
  }

  stop = (): void => {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private resume(): void {
    this.started = Date.now()
    this.timer = setTimeout(() => this.fail(new ConnectionFailureError("SSH handshake timed out", "timeout")), this.networkMs)
  }

  async prompt(ask: () => Promise<string[]>): Promise<string[]> {
    const start = Date.now()
    this.networkMs -= Math.max(0, start - this.started)
    this.stop()
    if (this.networkMs <= 0) throw new ConnectionFailureError("SSH handshake timed out", "timeout")
    const answers = await ask()
    this.remaining -= Math.max(0, Date.now() - start)
    if (this.signal.aborted || this.remaining <= 0) throw new ConnectionFailureError("SSH interaction expired", "cancelled")
    this.resume()
    return answers
  }
}

export class ConnectionConfig {
  private readonly trust: HostKeyVerifier
  private readonly keepalivePolicy: KeepalivePolicy

  constructor(private readonly options: SshConnectionManagerOptions) {
    this.trust = new HostKeyVerifier(options)
    this.keepalivePolicy = options.keepalivePolicy ?? { intervalMs: 15_000, countMax: 3 }
  }

  async build(
    record: ConnectionRecord,
    resolved: ResolvedConnectionRequest,
    fail: (error: Error) => void,
    isActive: () => boolean,
    interaction?: HandshakeBudget
  ): Promise<ConnectConfig> {
    const hostVerifier = this.trust.forTransport(record, resolved, fail, isActive)
    const config: ConnectConfig = {
      host: resolved.host,
      port: resolved.port,
      username: resolved.username,
      readyTimeout: resolved.readyTimeoutMs,
      keepaliveInterval: resolved.keepaliveSeconds === undefined ? this.keepalivePolicy.intervalMs : resolved.keepaliveSeconds * 1_000,
      keepaliveCountMax: this.keepalivePolicy.countMax,
      hostHash: "sha256",
      hostVerifier
    }
    let afterAgent: ((methods: string[]) => void) | undefined
    const ask = this.options.promptForAuth
    const keyFirst = resolved.authMethod === "privateKey" && resolved.interactive !== "only" && !!ask
    let key: ParsedKey | undefined
    if (keyFirst && resolved.identityFile) {
      try {
        const bytes = await (this.options.readPrivateKey ?? readFile)(resolved.identityFile)
        const parsed = ssh2.utils.parseKey(bytes, resolved.passphrase)
        if (!(parsed instanceof Error) && parsed.isPrivateKey()) key = parsed
      } catch {
        // Only offer a password after verifying the server and its advertised methods.
      }
    }
    if (resolved.interactive || keyFirst) {
      if (!ask || !interaction) throw new ConnectionFailureError("SSH interaction unavailable", "configuration")
      config.readyTimeout = resolved.readyTimeoutMs + interaction.remaining
      let sentPrimary = resolved.interactive === "only"
      let offeredPassword = false
      let sentSavedPassword = false
      const fallback = resolved.fallbackLogin
      const requestPassword = async (retry: boolean) => {
        const question = {
          connectionId: record.connectionId, generation: record.transportGeneration + 1,
          target: resolved.username + '@' + (resolved.trustHost ?? resolved.host) + ':' + resolved.port,
          title: '', instructions: '', expires: Date.now() + interaction.remaining
        }
        if (fallback && !retry) {
          await interaction.prompt(() => ask(record.owner, { ...question, purpose: 'confirm-password', prompts: [] }, interaction.signal))
          if (!isActive() || interaction.signal.aborted) return
          const saved = await fallback.load()
          if (saved) { sentSavedPassword = true; return saved }
        }
        if (!isActive() || interaction.signal.aborted) return
        const [password] = await interaction.prompt(() => ask(record.owner, {
          ...question, purpose: !fallback ? 'key-password-fallback' : retry ? 'replace-password' : 'new-password',
          prompts: [{ prompt: 'Password', echo: false }]
        }, interaction.signal))
        if (password && isActive() && !interaction.signal.aborted) fallback?.stage(password)
        return password
      }
      let agentAccepted = false
      let rounds = 0
      const keyboard = (methods: string[], partial: boolean, next: NextAuthHandler) => {
        if (!methods.includes("keyboard-interactive") || rounds >= 8 || !sentPrimary ||
          (resolved.interactive === "after-primary" && (!partial || (resolved.authMethod === "agent" && !agentAccepted)))) {
          fail(new ConnectionFailureError("SSH authentication rejected", "authentication"))
          return
        }
        next({ type: "keyboard-interactive", username: resolved.username,
          prompt: (title, instructions, _language, prompts, finish) => {
            if (!isActive()) return
            const start = Date.now()
            if (++rounds > 8 || interaction.remaining <= 0) {
              fail(new ConnectionFailureError("SSH interaction expired", "cancelled"))
              return
            }
            void interaction.prompt(() => ask(record.owner, {
              connectionId: record.connectionId, generation: record.transportGeneration + 1,
              target: resolved.username + "@" + (resolved.trustHost ?? resolved.host) + ":" + resolved.port,
              title, instructions, prompts: prompts.map(({ prompt, echo }) => ({ prompt, echo: echo === true })),
              expires: start + interaction.remaining
            }, interaction.signal)).then(answers => {
              if (isActive()) finish(answers)
            }).catch(error => {
              if (isActive()) fail(error instanceof ConnectionFailureError ? error : new ConnectionFailureError("SSH interaction cancelled", "cancelled"))
            })
          }
        })
      }
      config.authHandler = (methods, partial, next) => {
        if (!methods) return next("none")
        if (keyFirst) {
          if (!isActive() || interaction.signal.aborted) return
          if (!record.verifiedFingerprint) return fail(new ConnectionFailureError("Unverified SSH host", "host-key-rejected"))
          if (!sentPrimary && !partial && key && methods.includes("publickey")) {
            sentPrimary = true
            return next({ type: "publickey", username: resolved.username, key })
          }
          // Partial success belongs to the server's MFA sequence, not a failed key.
          if (!partial && (!offeredPassword || sentSavedPassword) && rounds === 0 && methods.includes("password")) {
            const retry = sentSavedPassword
            sentSavedPassword = false
            offeredPassword = true
            void requestPassword(retry).then(password => {
              if (!isActive() || interaction.signal.aborted) return
              if (!password) return fail(new ConnectionFailureError("SSH interaction cancelled", "cancelled"))
              sentPrimary = true
              next({ type: "password", username: resolved.username, password })
            }).catch(error => {
              if (isActive()) fail(error instanceof ConnectionFailureError ? error : new ConnectionFailureError("SSH interaction cancelled", "cancelled"))
            })
            return
          }
          if (resolved.interactive === "after-primary" && partial) return keyboard(methods, partial, next)
          if (!key && !offeredPassword) return fail(new ConnectionFailureError("SSH private key is unavailable", "configuration"))
          return fail(new ConnectionFailureError("SSH authentication rejected", "authentication"))
        }
        const primary = resolved.authMethod === "privateKey" ? "publickey" : resolved.authMethod
        if (!sentPrimary && methods.includes(primary === "agent" ? "publickey" : primary)) {
          sentPrimary = true
          if (primary === "agent") afterAgent = remaining => {
            agentAccepted = true
            keyboard(remaining, true, next)
          }
          return next(primary)
        }
        keyboard(methods, partial, next)
      }
      if (resolved.interactive === "only" || keyFirst) return config
    }
    if (resolved.authMethod === "password") {
      config.password = resolved.password
    } else if (resolved.authMethod === "privateKey") {
      if (!resolved.identityFile) throw new Error("Private key path is missing")
      try {
        config.privateKey = await (this.options.readPrivateKey ?? readFile)(resolved.identityFile)
      } catch {
        throw new ConnectionFailureError("SSH private key could not be loaded", "configuration")
      }
      config.passphrase = resolved.passphrase
    } else {
      try {
        const endpoint = resolved.agent ?? process.env.SSH_AUTH_SOCK ?? (process.platform === "win32" ? "pageant" : undefined)
        if (endpoint) {
          const agent = ssh2.createAgent(endpoint)
          const identities = agent.getIdentities.bind(agent)
          // Leave room for other authentication steps on servers with a low MaxAuthTries.
          agent.getIdentities = done => identities((error, keys) => done(error, keys?.slice(0, 3)))
          if (resolved.interactive === "after-primary") {
            if (!record.client) throw new Error("Missing SSH agent transport")
            config.agent = new MfaAgent(agent, record.client, isActive, methods => afterAgent?.(methods))
          } else config.agent = agent
        }
      } catch {
        throw new ConnectionFailureError("SSH agent could not be configured", "configuration")
      }
    }
    return config
  }
}
