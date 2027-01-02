import type { Client, ClientChannel } from "ssh2"
import { ConnectionFailureError, RemoteOperationError, type RemoteExecOptions } from "./types"
import { removeEmitterListener } from "./emitter-listener"

const DEFAULT_REMOTE_EXEC_TIMEOUT_MS = 10_000
const DEFAULT_REMOTE_EXEC_MAX_OUTPUT_BYTES = 1_048_576

export async function executeRemoteCommand(getClient: () => Client, command: string, options?: RemoteExecOptions): Promise<string> {
  if (!command || command.includes("\u0000") || command.length > 4_096) throw new Error("Invalid remote command")
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REMOTE_EXEC_TIMEOUT_MS
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_REMOTE_EXEC_MAX_OUTPUT_BYTES
  validateRemoteExecBounds(timeoutMs, maxOutputBytes)
  if (options?.signal?.aborted) throw cancelledRemoteOperation()

  const disconnected = () => new ConnectionFailureError("SSH connection lost during remote command", "network")
  let client: Client
  try { client = getClient() } catch { throw disconnected() }
  const current = (): boolean => {
    try { return getClient() === client } catch { return false }
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false
    let channel: ClientChannel | undefined
    let outputBytes = 0
    const chunks: Buffer[] = []
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    let abortListener: (() => void) | undefined

    const cleanup = (): void => {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
      timeoutId = undefined
      if (options?.signal && abortListener) options.signal.removeEventListener("abort", abortListener)
      abortListener = undefined
      if (!channel) return
      removeEmitterListener(channel, "data", onStdout)
      removeEmitterListener(channel, "error", onChannelError)
      removeEmitterListener(channel, "close", onClose)
      removeEmitterListener(channel.stderr, "data", onStderr)
    }
    const settleSuccess = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks).toString("utf8"))
    }
    const settleFailure = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      closeRemoteChannel(channel)
      reject(error)
    }
    const append = (data: unknown): void => {
      if (settled) return
      const chunk = remoteDataBuffer(data)
      outputBytes += chunk.byteLength
      if (outputBytes > maxOutputBytes) {
        settleFailure(new RemoteOperationError("Remote command output exceeded the configured limit", "output-limit"))
        return
      }
      chunks.push(chunk)
    }
    const onStdout = (data: Buffer): void => append(data)
    const onStderr = (data: Buffer): void => append(data)
    const onChannelError = (error: Error): void => {
      settleFailure(current() ? new RemoteOperationError(error.message || "Remote command channel failed", "channel-error") : disconnected())
    }
    const onClose = (code?: number | null): void => {
      // ssh2 also closes channels during socket cleanup. Never publish partial output
      // from a discarded client, even if the logical connection is ready again.
      if (!current()) return settleFailure(disconnected())
      if (code === null) return settleFailure(new RemoteOperationError("Remote command interrupted", "channel-error"))
      if (code !== undefined && code !== 0) return settleFailure(new RemoteOperationError("Remote command failed", "command-failed"))
      settleSuccess()
    }
    abortListener = (): void => settleFailure(cancelledRemoteOperation())
    if (options?.signal) options.signal.addEventListener("abort", abortListener, { once: true })
    timeoutId = setTimeout(() => {
      settleFailure(new RemoteOperationError("Remote command timed out", "timeout"))
    }, timeoutMs)

    try {
      client.exec(command, (error, openedChannel) => {
        if (settled) {
          closeRemoteChannel(openedChannel)
          return
        }
        if (!current()) {
          closeRemoteChannel(openedChannel)
          settleFailure(disconnected())
          return
        }
        if (error) {
          closeRemoteChannel(openedChannel)
          settleFailure(new RemoteOperationError(error.message || "Remote command channel failed", "channel-error"))
          return
        }
        if (!openedChannel) {
          settleFailure(new RemoteOperationError("Remote command channel was not opened", "channel-error"))
          return
        }
        channel = openedChannel
        channel.on("data", onStdout)
        channel.stderr.on("data", onStderr)
        channel.on("error", onChannelError)
        channel.on("close", onClose)
        if (options?.signal?.aborted) settleFailure(cancelledRemoteOperation())
      })
    } catch (error) {
      settleFailure(new RemoteOperationError(error instanceof Error ? error.message : "Remote command channel failed", "channel-error"))
    }
  })
}

function validateRemoteExecBounds(timeoutMs: number, maxOutputBytes: number): void {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new Error("Invalid remote execution bounds")
  }
}

function cancelledRemoteOperation(): RemoteOperationError {
  return new RemoteOperationError("Remote command was cancelled", "cancelled")
}

function remoteDataBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data)
  return Buffer.from(typeof data === "string" ? data : String(data))
}

function closeRemoteChannel(channel: ClientChannel | undefined): void {
  if (!channel) return
  const closable = channel as unknown as { close?: () => void; end?: () => void }
  if (typeof closable.close === "function") {
    try {
      closable.close()
      return
    } catch {
      // Fall back to ending the local stream when close is unavailable at runtime.
    }
  }
  try {
    closable.end?.()
  } catch {
    // Cleanup must not replace the operation failure.
  }
}
