import { describe, expect, it } from "vitest"
import type { SftpTransferTask } from "../../../electron/sftp/types"
import { mergeTransfers, transferBadge } from "./use-session-activity"

const now = Date.parse("2026-12-20T12:00:00Z")
const at = (ms: number) => new Date(now + ms).toISOString()
const upload: SftpTransferTask = {
  id: "a", workspaceId: "w", hostId: "h", direction: "upload", name: "a", remotePath: "/a",
  status: "running", bytesTransferred: 42, totalBytes: 100, attempt: 1, createdAt: at(-1000), updatedAt: at(0)
}
const done = { ...upload, status: "completed" as const }

describe("file activity of one SSH entry", () => {
  it("prioritizes unresolved errors then the oldest running copy, without inventing a percentage", () => {
    const down = { ...upload, id: "b", direction: "download" as const, totalBytes: 0, createdAt: at(-500) }
    expect(transferBadge([down, upload])).toEqual({ kind: "upload", percent: 42 })
    expect(transferBadge([down])).toEqual({ kind: "download", percent: undefined })
    expect(transferBadge([down, { ...upload, status: "failed" }])).toEqual({ kind: "failed" })
    expect(transferBadge([{ ...upload, bytesTransferred: 100 }])).toEqual({ kind: "upload", percent: 100 })
    expect(transferBadge([{ ...upload, direction: "move" }])).toBeUndefined()
    expect(transferBadge([{ ...upload, status: "queued" }])).toBeUndefined()
  })

  it("expires from the original completion timestamp and rejects a cancelled batch", () => {
    expect(transferBadge([done], now + 59_999)).toEqual({ kind: "completed" })
    expect(transferBadge([done], now + 60_000)).toBeUndefined()
    expect(transferBadge([{ ...done, updatedAt: "invalid" }], now)).toBeUndefined()
    const cancelled = { ...upload, id: "b", status: "cancelled" as const, createdAt: at(-3000), updatedAt: at(-500) }
    expect(transferBadge([cancelled, done], now)).toBeUndefined()
    expect(transferBadge([{ ...cancelled, updatedAt: at(-2000) }, done], now)).toEqual({ kind: "completed" })
  })

  it("rejects stale snapshots, lets a retry replace only its own failure", () => {
    expect(mergeTransfers([done], [upload])).toEqual([done])
    expect(mergeTransfers([upload], [{ ...upload, bytesTransferred: 0 }])).toEqual([upload])
    const failure = { ...upload, status: "failed" as const }
    const retry = { ...upload, attempt: 2 }
    expect(mergeTransfers([failure], [retry, failure])).toEqual([retry])
    expect(transferBadge(mergeTransfers([failure, { ...failure, id: "b" }], [retry]))).toEqual({ kind: "failed" })
  })
})
