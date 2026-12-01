import { Cloud, FolderOpen, MoreHorizontal, Pencil, Plus, Server, Trash2, X } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import type { WorkbenchBridge, WorkbenchProfile } from "../../../electron/workbench/types"
import type { HostProfile } from "../../app/types"
import type { WorkspaceSession } from "../terminal/session-state"
import { useI18n } from "../../i18n"
import "./workbench.css"

export function useWorkbenchText(): (en: string, zh: string) => string {
  const { locale } = useI18n()
  return (en, zh) => locale === "zh-CN" ? zh : en
}
export function WorkbenchDialog({ title, children, onClose }: { title: string; children: ReactNode; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { const previous = document.activeElement as HTMLElement | null; ref.current?.showModal(); return () => previous?.focus() }, [])
  return <dialog className="workbench-dialog" ref={ref} onCancel={event => { event.preventDefault(); onClose() }} aria-label={title} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <header><h2>{title}</h2><button type="button" aria-label="Close" onClick={onClose}><X size={18} /></button></header>{children}
  </dialog>
}

export function WorkspacesView({ bridge, hosts, sessions = [], onOpen }: { bridge?: WorkbenchBridge; hosts: readonly HostProfile[]; sessions?: readonly WorkspaceSession[]; onOpen(profile: WorkbenchProfile, fresh?: boolean): void }) {
  const l = useWorkbenchText()
  const [profiles, setProfiles] = useState<WorkbenchProfile[]>([])
  const [selected, setSelected] = useState<string>()
  const [editing, setEditing] = useState<WorkbenchProfile>()
  const [error, setError] = useState("")
  const [saving, setSaving] = useState(false)
  const [menu, setMenu] = useState<{ profile: WorkbenchProfile; x: number; y: number }>()
  const menuRef = useRef<HTMLDivElement>(null)
  const refresh = () => bridge?.list().then(setProfiles).catch(e => setError(String(e)))
  useEffect(() => { let current = true; void bridge?.list().then(p => { if (current) setProfiles(p) }).catch(e => { if (current) setError(String(e)) }); return () => { current = false } }, [bridge])
  useEffect(() => {
    if (!menu) return
    const previous = document.activeElement as HTMLElement | null
    menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus()
    const dismiss = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(undefined) }
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(undefined) }
    document.addEventListener("pointerdown", dismiss); document.addEventListener("keydown", key)
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", key); previous?.focus() }
  }, [menu])
  const update = (change: Partial<WorkbenchProfile>) => setEditing(current => current ? { ...current, ...change } : current)
  const showMenu = (profile: WorkbenchProfile, x: number, y: number) => { setSelected(profile.id); setMenu({ profile, x: Math.max(0, Math.min(x, window.innerWidth - 220)), y: Math.max(0, Math.min(y, window.innerHeight - 160)) }) }
  const edit = (p: WorkbenchProfile) => { setError(""); setEditing({ ...p, source: p.source === "local" ? "remote" : p.source }) }
  return <section className="workspaces-view">
    <header className="view-header"><div><span className="view-eyebrow">ROCKER / WORKSPACE</span><h1>Workspace</h1></div><button className="primary-command" disabled={!bridge} onClick={() => { setError(""); setEditing({ id: crypto.randomUUID(), name: "", source: "remote", cwd: "", executable: "codex" }) }}><Plus size={16} />{l("New workspace", "新建工作环境")}</button></header>
    <div className="workspaces-content">
      {!bridge && <p>{l("Open the desktop client to connect to Codex.", "请在桌面客户端连接 Codex。")}</p>}
      {error && <p role="alert" className="inline-error">{error}</p>}
      <div className="workspaces-grid">{profiles.map(p => {
        const Icon = p.source === "cloud" ? Cloud : Server
        const host = hosts.find(h => h.id === p.hostId)
        const related = sessions.filter(s => s.kind === "codex" && s.workbenchProfileId === p.id)
        const running = related.filter(s => s.kind === "codex" && s.running).length
        const waiting = related.some(s => s.kind === "codex" && s.waitingApproval)
        const failed = related.some(s => s.state === "error")
        const state = failed ? "error" : waiting ? "waiting" : running ? "running" : "idle"
        const status = p.source === "local" ? l("Legacy local workspace: edit to select an SSH Host", "旧版本本地工作环境：请编辑并选择 SSH 主机") : related.length ? `${related.length} ${l(related.length === 1 ? "session" : "sessions", "个会话")}${running ? ` · ${running} ${l("running", "运行中")}` : ""}${waiting ? ` · ${l("Approval needed", "等待确认")}` : ""}${failed ? ` · ${l("Error", "错误")}` : ""}` : l("Not opened", "未打开")
        return <article className="workspaces-card" data-selected={selected === p.id} key={p.id} onContextMenu={event => { event.preventDefault(); showMenu(p, event.clientX, event.clientY) }}>
          <div className="workspaces-card-top"><button className="workspaces-card-main" onClick={() => setSelected(p.id)} onDoubleClick={() => { if (p.source !== "local") onOpen(p) }} onKeyDown={event => { if (event.key === "Enter" && p.source !== "local") { event.preventDefault(); onOpen(p) } }} aria-label={p.name}><Icon size={26} /><span><strong title={p.name}>{p.name}</strong><small>{host ? `${host.name} · ${host.username}` : p.source === "local" ? l("Local (legacy)", "本地（旧版）") : l("Host unavailable", "主机不可用")}</small><code title={p.cwd}>{p.cwd}</code></span></button><span className="workspaces-source">{p.source === "local" ? l("Legacy", "旧版") : p.source === "remote" ? "Remote" : "Cloud"}</span><button className="workspaces-menu-button" aria-label={`${l("Actions for", "操作")} ${p.name}`} aria-haspopup="menu" aria-expanded={menu?.profile.id === p.id} title={l("Actions", "操作")} onClick={event => { const rect = event.currentTarget.getBoundingClientRect(); if (menu?.profile.id === p.id) setMenu(undefined); else showMenu(p, rect.left, rect.bottom) }}><MoreHorizontal size={18} /></button></div>
          <div className="workspaces-status" data-state={state}><span aria-hidden="true" />{status}</div>
        </article>
      })}</div>
      {bridge && profiles.length === 0 && <div className="workbench-empty"><FolderOpen size={32} /><h2>{l("Choose where to work", "选择工作环境")}</h2><p>{l("Add a project directory on an SSH Host.", "添加 SSH 主机上的项目目录。")}</p></div>}
    </div>
    {menu && createPortal(<div ref={menuRef} role="menu" aria-label={l("Workspace actions", "工作环境操作")} className="terminal-context-menu workspaces-context-menu" style={{ left: menu.x, top: menu.y }}>
      <button role="menuitem" disabled={menu.profile.source === "local"} onClick={() => { onOpen(menu.profile); setMenu(undefined) }}><FolderOpen size={14} />{l("Open", "打开")}</button>
      <button role="menuitem" disabled={menu.profile.source === "local"} onClick={() => { onOpen(menu.profile, true); setMenu(undefined) }}><Plus size={14} />{l("New Session", "新建会话")}</button>
      <button role="menuitem" onClick={() => { edit(menu.profile); setMenu(undefined) }}><Pencil size={14} />{l("Edit", "编辑")}</button>
      <button role="menuitem" onClick={() => { const p = menu.profile; setMenu(undefined); if (window.confirm(l("Delete this workspace configuration? Open sessions keep running.", "删除此工作环境配置？已打开的会话会继续运行。"))) void bridge?.remove(p.id).then(refresh).catch(e => setError(String(e))) }}><Trash2 size={14} />{l("Remove", "移除")}</button>
    </div>, document.body)}
    {editing && <WorkbenchDialog title={l("Workspace settings", "工作环境设置")} onClose={() => { if (!saving) setEditing(undefined) }}>
      <form className="workbench-form" onSubmit={event => { event.preventDefault(); if (!bridge) return; setSaving(true); void bridge.save(editing).then(async () => { await refresh(); setEditing(undefined) }).catch(e => setError(String(e))).finally(() => setSaving(false)) }}>
        <label>{l("Name", "名称")}<input autoFocus required maxLength={256} value={editing.name} onChange={e => update({ name: e.target.value })} /></label>
        <label>{l("Source", "来源")}<select value={editing.source} onChange={e => update({ source: e.target.value as "remote" | "cloud" })}><option value="remote">Remote</option><option value="cloud">Cloud</option></select></label>
        <label>{l("SSH Host", "SSH 主机")}<select required value={editing.hostId ?? ""} onChange={e => update({ hostId: e.target.value })}><option value="">{l("Choose a saved Host", "选择已保存的主机")}</option>{hosts.map(h => <option value={h.id} key={h.id}>{h.name} · {h.username}@{h.host}</option>)}</select>{editing.source === "cloud" && <small>{l("Save the supplied SSH address in Hosts first.", "请先在 Hosts 保存提供给你的 SSH 连接信息。")}</small>}</label>
        <label>{l("Project directory", "项目目录")}<input required value={editing.cwd} onChange={e => update({ cwd: e.target.value })} placeholder="/home/user/project" /></label>
        <label>{l("Codex executable", "Codex 可执行文件")}<input required value={editing.executable} onChange={e => update({ executable: e.target.value })} /><small>{l("Use an absolute path if Codex is not on the machine's PATH.", "若 Codex 不在目标机器的 PATH 中，请填写绝对路径。")}</small></label>
        {error && <p role="alert" className="inline-error">{error}</p>}
        <button className="primary-command" disabled={saving}>{l("Save workspace", "保存工作环境")}</button>
      </form>
    </WorkbenchDialog>}
  </section>
}
