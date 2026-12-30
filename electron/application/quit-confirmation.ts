import type { MessageBoxOptions } from "electron"
import type { ForwardingInfo } from "../ports/types"
import type { SftpManager } from "../sftp/sftp-manager"
import type { TerminalSessionInfo } from "../ssh/types"

interface QuitActivity {
  hosts: readonly { id: string; name: string }[]
  terminals: Pick<TerminalSessionInfo, "hostId" | "state">[]
  forwards: ForwardingInfo[]
  transfers: ReturnType<SftpManager["activeTransfers"]>
}

export function quitConfirmation(zh: boolean, activity: QuitActivity): MessageBoxOptions {
  const names = new Map(activity.hosts.map(host => [host.id, host.name.replace(/\s+/g, " ").slice(0, 64)]))
  const name = (id?: string) => (id && names.get(id)) || (zh ? "未命名主机" : "Unknown host")
  const sections: string[] = []
  const add = (heading: string, rows: string[]) => {
    if (!rows.length) return
    const counts = new Map<string, number>()
    for (const row of rows) counts.set(row, (counts.get(row) ?? 0) + 1)
    const lines = [...counts].slice(0, 6).map(([row, count]) => count > 1 ? `${row} × ${count}` : row)
    if (counts.size > lines.length) lines.push(`… +${counts.size - lines.length}`)
    sections.push(`${heading} (${rows.length})\n${lines.join("\n")}`)
  }
  add("SSH", activity.terminals.map(t => {
    if (t.state === "connected") return name(t.hostId)
    const state = t.state === "connecting" ? (zh ? "连接中" : "Connecting") : (zh ? "重连中" : "Reconnecting")
    return `${name(t.hostId)} · ${state}`
  }))
  add(zh ? "端口转发" : "Port Forwarding", activity.forwards
    .filter(f => f.status === "forwarding" || f.status === "starting" || f.status === "suspended")
    .map(f => {
      const state = f.status === "forwarding" ? "" : f.status === "starting" ? (zh ? " · 启动中" : " · Starting") : (zh ? " · 暂停" : " · Suspended")
      return `${f.hostId ? name(f.hostId) : (zh ? "临时转发" : "Temporary")} · ${f.localPort} → ${f.remotePort}${state}`
    }))
  const directions = zh ? { upload: "上传", download: "下载", move: "移动", copy: "跨主机复制" } : { upload: "Upload", download: "Download", move: "Move", copy: "Remote copy" }
  add("SFTP", activity.transfers.map(t => `${name(t.hostId)} · ${directions[t.direction]}${t.status === "queued" ? (zh ? " · 排队中" : " · Queued") : ""}`))
  return {
    type: "question", title: "Rocker", message: zh ? "确定退出 Rocker 吗？" : "Quit Rocker?",
    detail: sections.length ? [zh ? "退出将中断以下会话和任务：" : "Quitting will stop these sessions and tasks:", ...sections].join("\n\n") : "",
    buttons: zh ? ["取消", "退出"] : ["Cancel", "Quit"], defaultId: 0, cancelId: 0, noLink: true
  }
}
