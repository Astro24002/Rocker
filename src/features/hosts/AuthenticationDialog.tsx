import { useEffect, useRef, useState } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { AuthEvent } from "../../../electron/ssh/auth-prompts"
import { useI18n } from "../../i18n"
import "./authentication.css"

type Api = NonNullable<RockerBridge["authentication"]>

export function AuthenticationDialog({ api }: { api: Api }) {
  const { locale } = useI18n()
  const zh = locale === "zh-CN"
  const [queue, setQueue] = useState<AuthEvent[]>([])
  const [now, setNow] = useState(Date.now)
  const dialog = useRef<HTMLDialogElement>(null)
  const current = queue[0]
  const question = current?.question
  useEffect(() => api.subscribe(event => {
    setQueue(items => event.question ? [...items, event] : items.filter(item => item.id !== event.id))
  }), [api])
  useEffect(() => {
    const node = dialog.current
    if (!node || !current) return
    node.showModal()
    node.querySelector("input")?.focus()
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => { clearInterval(timer); node.close() }
  }, [current])
  if (!question) return null
  const passwordFallback = !!question.purpose
  const confirm = question.purpose === 'confirm-password'
  const retry = question.purpose === 'replace-password'
  const save = retry || question.purpose === 'new-password'
  const heading = retry ? (zh?'已保存的密码登录失败':'Saved password rejected')
    : save ? (zh?'使用密码登录':'Password sign-in')
    : passwordFallback ? (zh?'私钥登录失败':'Private key login failed') : (zh?'SSH 交互认证':'SSH authentication')
  const hint = confirm ? (zh?'是否改用密码登录？如有已保存的密码，将先尝试一次。':'Switch to password sign-in? A saved password will be tried once if available.')
    : save ? (zh?'请输入密码，登录成功后才会保存。':'Enter a password. It will only be saved after successful sign-in.')
    : passwordFallback ? (zh?'可改用密码，仅用于本次连接，不会保存。':'Try a password for this connection only. It won’t be saved.') : (zh?'来自服务器的提示':'Server challenge')

  const respond = (answers?: string[]) => {
    setQueue(items => items.filter(item => item.id !== current.id))
    void api.answer(current.id, answers).catch(() => undefined)
  }
  return <dialog key={current.id} ref={dialog} className="ssh-auth" aria-labelledby="ssh-auth-heading"
    onCancel={event => { event.preventDefault(); respond() }}>
    <form onSubmit={event => {
      event.preventDefault()
      const fields = new FormData(event.currentTarget)
      event.currentTarget.reset()
      respond(question.prompts.map((_, i) => String(fields.get(String(i)) ?? "")))
    }}>
      <h2 id="ssh-auth-heading">{heading}</h2>
      <strong dir="auto">{question.target}</strong>
      <small>{hint} · {Math.max(0, Math.ceil((question.expires - now) / 1000))}s</small>
      {question.title && <div dir="auto">{question.title}</div>}
      {question.instructions && <div dir="auto">{question.instructions}</div>}
      {question.prompts.map((p, i) => <label className="field" key={i}>
        <span dir="auto">{passwordFallback ? (zh ? "密码" : "Password") : p.prompt || (zh ? "应答" : "Response")}</span>
        <input name={String(i)} required={passwordFallback} type={!passwordFallback && p.echo ? "text" : "password"} autoComplete="off" maxLength={4096} />
      </label>)}
      <footer>
        <button type="button" className="secondary-command" onClick={() => respond()}>{zh ? "取消" : "Cancel"}</button>
        <button type="submit" className="primary-command">{save ? (zh?'登录并保存':'Sign in and save') : passwordFallback ? (zh ? "使用密码登录" : "Log in with password") : (zh ? "继续认证" : "Continue")}</button>
      </footer>
    </form>
  </dialog>
}
