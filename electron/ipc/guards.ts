import { sameRuntimeOwner, type RuntimeOwner } from "../runtime/owner"
import { sanitizeDiagnosticReason } from "../diagnostics/sanitize"
import type { HostProfile } from "../storage/types"
import { isValidSessionId, validateDimensions } from "./validation"
import type { IpcDependencies } from "./dependencies"

const workspaceFailures = {
  "pf-open": { category: "forwarding", action: "open-failed", message: "PF connection failed" },
  "pf-scan": { category: "forwarding", action: "scan-failed", message: "Port scan failed" },
  "sftp-open": { category: "connection", action: "sftp-open-failed", message: "SFTP connection failed" }
} as const

export function workspaceFailure(dependencies: IpcDependencies, operation: keyof typeof workspaceFailures, error: unknown): Error {
  // Never forward a server message, account name or command output across IPC.
  const reason = sanitizeDiagnosticReason(isRecord(error) ? error.reason : undefined) ?? "unknown"
  const { category, action, message } = workspaceFailures[operation]
  dependencies.diagnostics.record({ category, action, reason })
  return new Error(`${message}: ${reason}`)
}

export function normalizeDimensions(cols: unknown, rows: unknown): { cols: number; rows: number } {
  if (!validateDimensions(cols, rows)) throw new Error("Invalid terminal dimensions")
  return { cols: cols as number, rows: rows as number }
}

export function assertCurrentOwner(dependencies: IpcDependencies, owner: RuntimeOwner): void {
  const currentOwner = dependencies.windows.currentOwnerForWebContents(owner.webContentsId)
  if (!currentOwner || !sameRuntimeOwner(currentOwner, owner)) {
    throw new Error("Renderer owner was replaced")
  }
}

export function currentOwnerForWebContents(dependencies: IpcDependencies, webContentsId: number): RuntimeOwner {
  const owner = dependencies.windows.currentOwnerForWebContents(webContentsId)
  if (!owner) throw new Error("Renderer generation is not active")
  return owner
}

export function assertOwnedSession(dependencies: IpcDependencies, owner: RuntimeOwner, sessionId: unknown): asserts sessionId is string {
  if (!isValidSessionId(sessionId)) throw new Error("Invalid session identifier")
  const sessionOwner = dependencies.sessions.ownerForSession(sessionId)
  if (sessionOwner === undefined) throw new Error("Terminal session was not found")
  if (!sameRuntimeOwner(sessionOwner, owner)) {
    throw new Error(sessionOwner.webContentsId === owner.webContentsId
      ? "Session is owned by another renderer generation"
      : "Session is owned by another window")
  }
}

export function assertOwnedConnection(dependencies: IpcDependencies, owner: RuntimeOwner, connectionId: unknown): asserts connectionId is string {
  if (!isValidSessionId(connectionId)) throw new Error("Invalid SSH connection identifier")
  const connectionOwner = dependencies.connections.ownerForConnection(connectionId)
  if (connectionOwner === undefined) throw new Error("SSH connection is owned by another window")
  if (!sameRuntimeOwner(connectionOwner, owner)) {
    throw new Error(connectionOwner.webContentsId === owner.webContentsId
      ? "SSH connection is owned by another renderer generation"
      : "SSH connection is owned by another window")
  }
}

export function assertOwnedForwarding(dependencies: IpcDependencies, owner: RuntimeOwner, forwardingId: unknown): asserts forwardingId is string {
  if (!isValidSessionId(forwardingId)) throw new Error("Invalid forwarding identifier")
  const forwardingOwner = dependencies.forwarding.ownerForForwarding(forwardingId)
  if (forwardingOwner === undefined) throw new Error("Port forwarding is owned by another window")
  if (!sameRuntimeOwner(forwardingOwner, owner)) {
    throw new Error(forwardingOwner.webContentsId === owner.webContentsId
      ? "Port forwarding is owned by another renderer generation"
      : "Port forwarding is owned by another window")
  }
}

export function isNonBlankBoundedString(value: unknown, maximumLength: number): value is string {
  return isBoundedString(value, maximumLength) && value.trim().length > 0
}

export function assertId(value: unknown, kind: string): asserts value is string {
  if (!isBoundedString(value, 128)) throw new Error(`Invalid ${kind} identifier`)
}

export async function requireHost(dependencies: IpcDependencies, hostId: string): Promise<HostProfile> {
  const host = (await dependencies.hosts.list()).find((candidate) => candidate.id === hostId)
  if (!host) throw new Error("Host profile not found")
  return host
}

export function isValidRemotePort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value)
}

export function isBoundedString(value: unknown, maximumLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximumLength
}
