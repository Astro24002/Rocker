import { BaseAgent, type Client, type IdentityCallback, type ParsedKey, type SignCallback, type SigningRequestOptions } from "ssh2"

type FailureHandler = (protocol: unknown, methods: string[], partial: boolean) => void
interface AgentClient extends Client {
  _protocol?: { _handlers?: { USERAUTH_FAILURE?: FailureHandler } }
}

// ssh2 1.17 advances to another agent key before passing partial success to
// authHandler. Observe only the response to a successful signature on this client.
// Remove this adapter when ssh2 forwards agent partial success natively.
export class MfaAgent extends BaseAgent {
  constructor(
    private readonly agent: BaseAgent,
    private readonly client: Client,
    private readonly active: () => boolean,
    private readonly onPartial: (methods: string[]) => void
  ) { super() }

  getIdentities(done: IdentityCallback): void {
    this.agent.getIdentities(done)
  }

  sign(key: ParsedKey | string | Buffer, data: Buffer, options: SigningRequestOptions | SignCallback, callback?: SignCallback): void {
    const done = typeof options === "function" ? options : callback
    this.agent.sign(key, data, typeof options === "function" ? {} : options, (error, signature) => {
      if (!this.active()) return
      if (error || !signature) return done?.(error ?? new Error("SSH agent signature unavailable"))
      const handlers = (this.client as AgentClient)._protocol?._handlers
      const original = handlers?.USERAUTH_FAILURE
      if (!handlers || typeof original !== "function" || !Object.getOwnPropertyDescriptor(handlers, "USERAUTH_FAILURE")?.writable) {
        return done?.(new Error("SSH agent MFA unavailable"))
      }
      const restore = () => {
        if (handlers.USERAUTH_FAILURE === receive) handlers.USERAUTH_FAILURE = original
        this.client.removeListener("ready", restore)
        this.client.removeListener("close", restore)
      }
      const receive: FailureHandler = (protocol, methods, partial) => {
        restore()
        if (!this.active()) return
        if (partial === true) this.onPartial(methods)
        else original(protocol, methods, partial)
      }
      handlers.USERAUTH_FAILURE = receive
      this.client.once("ready", restore)
      this.client.once("close", restore)
      done?.(null, signature)
    })
  }
}
