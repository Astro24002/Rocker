import { describe, expect, it, vi } from "vitest"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { prepareStartupWorkspace } from "./startup-workspace"
import { JsonStore } from "../storage/json-store"
import { WorkspaceSnapshotStore } from "../storage/workspace-store"
import type { StoredWorkspaceDocument } from "../storage/types"

const oldWorkspace: StoredWorkspaceDocument = {
  version: 1,
  windows: [{ workspaceId: "11111111-1111-4111-8111-111111111111", maximized: false, sessions: [
    { sessionId: "22222222-2222-4222-8222-222222222222", hostId: "old", label: "old", cols: 80, rows: 24 }
  ] }]
}

describe("cold startup workspace", () => {
  it("does not discard an empty installation", async () => {
    const snapshots = { loadWithStatus: vi.fn(async () => ({ status: "defaulted" as const, reason: "missing" as const, value: { version: 1 as const, windows: [] } })), discardSessionRecords: vi.fn() }
    expect((await prepareStartupWorkspace(snapshots, vi.fn())).status).toBe("defaulted")
    expect(snapshots.discardSessionRecords).not.toHaveBeenCalled()
  })

  it("blocks restoration when discarding old sessions fails", async () => {
    const error = new Error("write failed")
    const snapshots = { loadWithStatus: vi.fn(async () => ({ status: "ok" as const, value: oldWorkspace })), discardSessionRecords: vi.fn().mockRejectedValue(error) }
    const report = vi.fn()
    expect((await prepareStartupWorkspace(snapshots, report)).status).toBe("blocked")
    expect(report).toHaveBeenCalledWith("startup-discard-sessions", error)
  })

  it("discards old sessions before allowing window restoration", async () => {
    const snapshots = { loadWithStatus: vi.fn(async () => ({ status: "ok" as const, value: oldWorkspace })), discardSessionRecords: vi.fn(async () => undefined) }
    const result = await prepareStartupWorkspace(snapshots, vi.fn())
    expect(result).toEqual({ status: "ok", value: { version: 1, windows: [
      { workspaceId: oldWorkspace.windows[0].workspaceId, maximized: false, sessions: [] }
    ] } })
    expect(snapshots.discardSessionRecords).toHaveBeenCalledOnce()
  })

  it("blocks restoring a real snapshot if clearing its persisted sessions fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rocker-startup-"))
    const file = join(directory, "workspace.json")
    try {
      await writeFile(file, JSON.stringify(oldWorkspace))
      const snapshots = new WorkspaceSnapshotStore(file)
      const write = vi.spyOn(JsonStore.prototype, "write").mockRejectedValueOnce(new Error("write failed"))
      const report = vi.fn()
      expect((await prepareStartupWorkspace(snapshots, report)).status).toBe("blocked")
      expect(report).toHaveBeenCalledWith("startup-discard-sessions", expect.any(Error))
      write.mockRestore()
      const reloaded = await snapshots.loadWithStatus({ reload: true })
      expect(reloaded.status).toBe("ok")
      if (reloaded.status === "blocked") throw new Error("unexpected blocked workspace")
      expect(reloaded.value.windows[0].sessions).toHaveLength(0)
      expect(JSON.parse(await readFile(file, "utf8")).windows[0].sessions).toHaveLength(0)
    } finally {
      vi.restoreAllMocks()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
