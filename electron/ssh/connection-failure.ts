import type { AuthMethod } from "../storage/types"
import { ConnectionFailureError, type ConnectionFailureReason } from "./types"

export type ConnectionResolutionFailureReason = Extract<ConnectionFailureReason, "authentication" | "configuration" | "cancelled">

export class ConnectionResolutionError extends ConnectionFailureError {
  public constructor(message: string, public readonly reason: ConnectionResolutionFailureReason = "configuration") {
    super(message, reason)
  }
}

export class HostKeyError extends Error {
  public constructor(message: string, public readonly reason: "host-key-changed" | "host-key-rejected") {
    super(message)
  }
}

export function failureReason(error: unknown, fallback?: ConnectionFailureReason, authMethod?: AuthMethod): ConnectionFailureReason {
  if (error instanceof ConnectionFailureError) return error.reason
  if (error instanceof HostKeyError) return error.reason
  if (fallback !== undefined) return fallback
  const message = error instanceof Error ? error.message.toLowerCase() : ""
  const { code, level } = ssh2ErrorMetadata(error)
  if (authMethod === "agent" && isAgentEndpointFailure(message, code)) return "configuration"
  if (authMethod === "privateKey" && isPrivateKeyConfigurationFailure(message)) return "configuration"
  if (level === "client-authentication" || isKnownAuthenticationFailure(message)) return "authentication"
  if (level === "client-timeout" || code === "etimedout") return "timeout"
  if (level === "client-dns" || code === "enotfound" || code === "eai_again" || code === "eai_fail") return "dns"
  return "network"
}

export function normalizeConnectionFailure(error: unknown, authMethod: AuthMethod): Error {
  if (error instanceof ConnectionFailureError) return error
  const message = error instanceof Error ? error.message.toLowerCase() : ""
  const { code } = ssh2ErrorMetadata(error)
  if (authMethod === "privateKey" && isPrivateKeyConfigurationFailure(message)) {
    return new ConnectionFailureError("SSH private key is invalid or unsupported", "configuration")
  }
  if (authMethod === "agent" && isAgentEndpointFailure(message, code)) {
    return new ConnectionFailureError("SSH agent endpoint is unavailable", "configuration")
  }
  return error instanceof Error ? error : new Error("SSH connection failed")
}

function isPrivateKeyConfigurationFailure(message: string): boolean {
  return message.startsWith("cannot parse privatekey:") ||
    message.startsWith("privatekey value contains") ||
    message.startsWith("privatekey value does not") ||
    message === "private key path is missing"
}

function isAgentEndpointFailure(message: string, code: string): boolean {
  if (knownAgentEndpointFailures.has(message)) return true
  if (code !== "enoent" && code !== "eacces") return false
  return agentSocketPathSegment.test(message)
}

function isKnownAuthenticationFailure(message: string): boolean {
  return knownAuthenticationFailures.has(message)
}

function ssh2ErrorMetadata(error: unknown): { code: string; level: string } {
  if (!error || typeof error !== "object") return { code: "", level: "" }
  const metadata = error as { code?: unknown; level?: unknown }
  return {
    code: typeof metadata.code === "string" ? metadata.code.toLowerCase() : "",
    level: typeof metadata.level === "string" ? metadata.level.toLowerCase() : ""
  }
}

const knownAuthenticationFailures = new Set([
  "authentication failed",
  "auth failed",
  "all configured authentication methods failed"
])

const knownAgentEndpointFailures = new Set([
  "failed to connect to agent",
  "invalid pagent.exe arguments",
  "pageant is not running",
  "pagent.exe could not create an mmap",
  "pagent.exe could not set mode for stdin",
  "pagent.exe could not set mode for stdout",
  "pagent.exe did not get expected input payload",
  "invalid cygwin unix socket path",
  "malformed cygwin unix socket file",
  "problem negotiating cygwin unix socket security"
])

const agentSocketPathSegment = /(?:^|[\\/])(?:agent|ssh-agent|openssh-ssh-agent)(?:[\\/]|$|\.(?:sock|socket|pipe|[0-9]+)(?=$|[^\w.-]))/

export function withFailureReason(error: unknown, reason: ConnectionFailureReason): Error {
  const normalized = error instanceof Error ? error : new Error("SSH connection failed")
  if ("reason" in normalized) return normalized
  Object.defineProperty(normalized, "reason", { configurable: true, enumerable: false, value: reason })
  return normalized
}

export function resolutionFailureReason(error: unknown): ConnectionResolutionFailureReason {
  if (error instanceof ConnectionFailureError &&
    (error.reason === "authentication" || error.reason === "configuration" || error.reason === "cancelled")) {
    return error.reason
  }
  return error instanceof ConnectionResolutionError ? error.reason : "configuration"
}

export function cancelledFailure(): ConnectionFailureError {
  return new ConnectionFailureError("SSH connection acquisition was cancelled", "cancelled")
}

export function connectionClosedFailure(): ConnectionFailureError {
  return new ConnectionFailureError("SSH connection was closed", "cancelled")
}
