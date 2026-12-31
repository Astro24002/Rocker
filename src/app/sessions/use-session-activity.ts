import { useEffect } from "react"
import type { SftpTransferTask } from "../../../electron/sftp/types"
import type { TransferBadge, WorkspaceSessionPatch } from "../../features/terminal/session-state"

const ongoing = (task: SftpTransferTask) => task.status === "queued" || task.status === "running"

// IPC snapshots and start/retry responses may arrive after newer progress events.
export function mergeTransfers(current: SftpTransferTask[], incoming: SftpTransferTask[]): SftpTransferTask[] {
  const tasks = new Map(current.map(task => [task.id, task]))
  for (const task of incoming) {
    const prev = tasks.get(task.id)
    if (prev && prev.attempt > task.attempt) continue
    if (prev && prev.attempt === task.attempt) {
      if (prev.updatedAt > task.updatedAt || (!ongoing(prev) && ongoing(task))) continue
      if (prev.status === "running" && task.status === "queued") continue
      if (prev.updatedAt === task.updatedAt && ongoing(task) && prev.bytesTransferred > task.bytesTransferred) continue
    }
    tasks.set(task.id, task)
  }
  return [...tasks.values()]
}

export function transferBadge(tasks: readonly SftpTransferTask[], now = Date.now()): TransferBadge | undefined {
  let running: SftpTransferTask | undefined
  let latest: SftpTransferTask | undefined
  let queued = false
  for (const task of tasks) {
    if (task.direction === "move") continue
    if (task.status === "failed") return { kind: "failed" }
    if (task.status === "queued") queued = true
    if (task.status === "running" && (!running || task.createdAt < running.createdAt)) running = task
    if (!latest || task.updatedAt >= latest.updatedAt) latest = task
  }
  if (running && running.direction !== "move") {
    const percent = running.totalBytes && running.totalBytes > 0
      ? Math.max(0, Math.min(100, Math.round(running.bytesTransferred / running.totalBytes * 100))) : undefined
    return { kind: running.direction === "copy" ? "upload" : running.direction, percent }
  }
  if (queued || latest?.status !== "completed" || !(now - Date.parse(latest.updatedAt) < 60_000)) return
  // A batch consists of overlapping copies. A cancelled member prevents a success tick.
  let start = latest.createdAt
  const copies = tasks.filter(task => task.direction !== "move").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  for (const task of copies) {
    if (task.updatedAt < start) break
    if (task.status === "cancelled") return
    if (task.createdAt < start) start = task.createdAt
  }
  return { kind: "completed" }
}

export function useSessionActivity(workspaceId: string | undefined, tasks: readonly SftpTransferTask[],
  onPatch: (id: string, patch: WorkspaceSessionPatch) => void) {
  const owned = tasks.filter(task => task.workspaceId === workspaceId)
  const activeTransferCount = tasks.filter(task => ongoing(task) && (task.workspaceId === workspaceId || task.sourceWorkspaceId === workspaceId)).length
  const { kind, percent } = transferBadge(owned) ?? {}
  useEffect(() => {
    if (workspaceId) {
      onPatch(workspaceId, { kind: "sftp", activeTransferCount, transferBadge: kind ? { kind, percent } : undefined })
    }
  }, [activeTransferCount, kind, onPatch, percent, workspaceId])
}
