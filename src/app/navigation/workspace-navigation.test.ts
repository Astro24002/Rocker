import { describe, expect, it } from "vitest"
import { activateSession, createTerminalWorkspaceState, openSession } from "../../features/terminal/session-state"
import { navigationReducer, resolveNavigation } from "./workspace-navigation"

function mixedWorkspace() {
  let workspace = createTerminalWorkspaceState()
  for (const kind of ["ssh", "sftp", "pf"] as const) {
    workspace = openSession(workspace, { kind, id: kind, hostId: "g11", label: "G11" })
  }
  return workspace
}

describe("session navigation", () => {
  it("rejects duplicate endpoints without swapping panes or allocating another workspace", () => {
    const initial = { workspace: createTerminalWorkspaceState(), destination: "sftp" as const }
    const local = navigationReducer(initial, { type: "sftpPane", side: "right", source: "local" })
    expect(local.panes).toEqual({ left: "hosts", right: "local" })
    expect(navigationReducer(local, { type: "sftpPane", side: "left", source: "local" })).toBe(local)
    const source = { id: "one", hostId: "h", label: "G11" }
    const remote = navigationReducer(local, { type: "sftpPane", side: "left", source })
    expect(navigationReducer(remote, { type: "sftpPane", side: "right", source: { ...source, id: "two" } })).toBe(remote)
    expect(navigationReducer(remote, { type: "close", id: "one" }).panes).toEqual(local.panes)
  })
  it("preserves the original standalone file page when an attached one outlives its terminal", () => {
    const initial = { workspace: mixedWorkspace(), destination: "session" as const }
    const attached = navigationReducer(initial, { type: "files", ownerId: "ssh", id: "files", path: "/opt" })
    expect(resolveNavigation(attached)).toMatchObject({ activeSession: { id: "ssh" }, activeNav: "session-sftp" })
    const closed = navigationReducer(attached, { type: "close", id: "ssh" })
    expect(resolveNavigation(closed)).toMatchObject({ activeSession: { id: "files", label: "G11 (1)", browser: { path: "/opt" } }, activeNav: "session-sftp" })
    expect(closed.workspace.sessions.find(item => item.id === "sftp")).toBe(initial.workspace.sessions[1])
  })
  it("preserves the selected terminal and never adds a row when switching PF hosts", () => {
    const workspace = activateSession(mixedWorkspace(), "ssh")
    const first = navigationReducer({ workspace, destination: "session" }, { type: "forwarding", hostId: "g11" })
    const next = navigationReducer(first, { type: "forwarding", hostId: "g12" })
    expect(next.workspace).toBe(workspace)
    expect(resolveNavigation(next)).toMatchObject({ activeSession: { id: "ssh" }, activeNav: "host-port-forwarding", forwardingTarget: { hostId: "g12" } })
    expect(navigationReducer(next, { type: "forwarding", hostId: "g12" })).toBe(next)
    expect(resolveNavigation(navigationReducer(next, { type: "close", id: "ssh" })).activeNav).toBe("host-port-forwarding")
  })
  it.each([
    ["ssh", "sftp", "host-sftp"],
    ["sftp", "ssh", "sftp"],
    ["pf", "sftp", "port-forwarding"]
  ])("closing active %s derives the visible destination from the next selection or PF overview", (id, next, page) => {
    const state = { workspace: activateSession(mixedWorkspace(), id), destination: "session" as const }
    const closed = navigationReducer(state, { type: "close", id })
    expect(closed.workspace.activeSessionId).toBe(next)
    expect(resolveNavigation(closed).activeNav).toBe(page)
    expect(closed.workspace.sessions).toHaveLength(2)
  })

  it("does not navigate away from a new selection when a delayed close resolves", () => {
    const initial = { workspace: activateSession(mixedWorkspace(), "sftp"), destination: "session" as const }
    const focused = navigationReducer(initial, { type: "showSession", update: current => activateSession(current, "pf") })
    const closed = navigationReducer(focused, { type: "close", id: "sftp" })
    expect(resolveNavigation(closed)).toMatchObject({ activeNav: "host-port-forwarding", activeSession: { id: "pf" } })
    const history = navigationReducer(closed, { type: "navigate", destination: "history" })
    const after = navigationReducer(history, { type: "close", id: "pf" })
    expect(resolveNavigation(after).activeNav).toBe("history")
    expect(after.workspace.activeSessionId).toBe("ssh")
  })

  it("resolves legacy SSH, missing selection, and closing the last session", () => {
    const workspace = { sessions: [{ id: "a", hostId: "g11", label: "G11", state: "idle" as const, channelGeneration: 0 }], activeSessionId: "a" }
    const state = { workspace, destination: "session" as const }
    expect(resolveNavigation(state).activeNav).toBe("terminal")
    expect(resolveNavigation({ ...state, workspace: { ...workspace, activeSessionId: "missing" } }).activeNav).toBe("hosts")
    const closed = navigationReducer(state, { type: "close", id: "a" })
    expect(resolveNavigation(closed)).toEqual({ activeNav: "hosts", activeSession: undefined })
  })
})
