import { describe, expect, it } from "vitest"
import type { StoredWorkspaceWindow } from "../types"
import { restoreWorkspace, serializeWorkspace } from "./workspace-snapshot"

const ssh = { sessionId: "one", hostId: "g", label: "G11", cols: 80, rows: 24 }
const snapshot: StoredWorkspaceWindow = {
  workspaceId: "window", maximized: false, activeSessionId: "two",
  sessions: [
    ssh,
    { sessionId: "files", hostId: "g", label: "Files", kind: "sftp", path: "/home/me" },
    { ...ssh, sessionId: "two", label: "G11 (1)" },
    { sessionId: "ports", hostId: "g", label: "Ports", kind: "pf", profileId: "rule", applicationProtocol: "https" }
  ]
}

describe("window snapshot adapter", () => {
  it("keeps additional legacy SFTP pages reachable without changing the stored format", () => {
    const sessions = [snapshot.sessions[1], { ...snapshot.sessions[1], sessionId: "another", path: "/etc" }]
    const { workspace } = restoreWorkspace({ ...snapshot, sessions, activeSessionId: "another" }, [{ id: "g" }])
    expect(workspace.sessions[0]).not.toHaveProperty("detached")
    expect(workspace.sessions[1]).toMatchObject({ detached: true, browser: { path: "/etc" } })
    expect(serializeWorkspace(workspace)).toEqual({ activeSessionId: "another", sessions })
  })

  it("round trips legacy SSH and mixed pages without runtime state or additional SSH opens", () => {
    const restored = restoreWorkspace(snapshot, [{ id: "g" }])
    expect(restored.pending).toEqual([
      { sessionId: "one", hostId: "g", restorePriority: "background" },
      { sessionId: "two", hostId: "g", restorePriority: "active" }
    ])
    expect(serializeWorkspace(restored.workspace)).toEqual({ activeSessionId: "two", sessions: snapshot.sessions.filter(row => row.kind !== "pf") })
    expect(restored.forwardingHostId).toBeUndefined()
  })

  it("converts only the selected legacy PF page to a host target without a PTY", () => {
    const restored = restoreWorkspace({ ...snapshot, activeSessionId: "ports" }, [{ id: "g" }])
    expect(restored.forwardingHostId).toBe("g")
    expect(restored.workspace.activeSessionId).toBe("two")
    expect(restored.workspace.sessions.map(row => row.id)).toEqual(["one", "files", "two"])
    expect(restored.pending).toHaveLength(2)
  })

  it("distinguishes a blocked host inventory from a known missing host", () => {
    const unavailable = restoreWorkspace(snapshot, [], false)
    expect(unavailable.pending).toHaveLength(2)
    const missing = restoreWorkspace(snapshot, [])
    expect(missing.pending).toEqual([])
    expect(missing.workspace.sessions[0]).toMatchObject({ kind: "ssh", state: "error", reason: "configuration" })
  })

  it("ignores duplicate ids and excludes invalid SSH dimensions and dangling layout leaves on save", () => {
    const restored = restoreWorkspace({
      ...snapshot, sessions: [ssh, { ...ssh, label: "duplicate" }, { ...ssh, sessionId: "two", cols: 0 }],
      layout: { kind: "split", direction: "horizontal", ratio: 0.5,
        first: { kind: "leaf", sessionId: "one" }, second: { kind: "leaf", sessionId: "two" } }
    }, [{ id: "g" }])
    expect(restored.pending).toHaveLength(2)
    expect(serializeWorkspace(restored.workspace)).toEqual({
      sessions: [ssh], activeSessionId: undefined, layout: { kind: "leaf", sessionId: "one" }
    })
  })
})
