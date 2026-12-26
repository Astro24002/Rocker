import { randomUUID } from "node:crypto"
import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import { ConnectionFailureError } from "./types"

export interface AuthQuestion {
  purpose?: 'key-password-fallback' | 'confirm-password' | 'new-password' | 'replace-password'
  connectionId: string
  generation: number
  target: string
  title: string
  instructions: string
  prompts: { prompt: string; echo: boolean }[]
  expires: number
}

export type AuthEvent = { id: string; question?: AuthQuestion }
export type AuthPromptHandler = (owner: RuntimeOwner, question: AuthQuestion, signal: AbortSignal) => Promise<string[]>

const clean = (text: string) => text.slice(0, 1024).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ")

export class AuthPrompts {
  private pending = new Map<string, { owner: RuntimeOwner; count: number; expires: number; finish(answers?: string[]): void }>()

  constructor(private send: (owner: RuntimeOwner, event: AuthEvent) => boolean) {}

  ask: AuthPromptHandler = (owner, question, signal) => new Promise((resolve, reject) => {
    const id = randomUUID()
    if (signal.aborted || question.prompts.length > 8 || question.expires <= Date.now()) {
      reject(new ConnectionFailureError("SSH interaction cancelled", "cancelled"))
      return
    }
    const cancel = () => finish()
    const finish = (answers?: string[]) => {
      if (!this.pending.delete(id)) return
      clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
      if (answers) resolve(answers)
      else reject(new ConnectionFailureError("SSH interaction cancelled", "cancelled"))
      this.send(owner, { id })
    }
    const timer = setTimeout(cancel, question.expires - Date.now())
    this.pending.set(id, { owner, count: question.prompts.length, expires: question.expires, finish })
    signal.addEventListener("abort", cancel, { once: true })
    const safe = { ...question, title: clean(question.title), target: clean(question.target),
      instructions: clean(question.instructions), prompts: question.prompts.map(p => ({ prompt: clean(p.prompt), echo: p.echo === true })) }
    if (!this.send(owner, { id, question: safe })) cancel()
  })

  answer(owner: RuntimeOwner, id: unknown, answers: unknown): boolean {
    const request = typeof id === "string" ? this.pending.get(id) : undefined
    if (!request || !sameRuntimeOwner(owner, request.owner) || request.expires <= Date.now()) return false
    if (answers !== undefined && (!Array.isArray(answers) || answers.length !== request.count ||
      !answers.every(value => typeof value === "string" && value.length <= 4096))) return false
    request.finish(answers)
    return true
  }
}
