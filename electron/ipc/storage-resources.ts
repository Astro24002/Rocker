import type { LoadResult, StorageFailureReason, StorageHealth, StorageKind } from "../storage/storage-result"
import type { BootstrapResource } from "./bridge-contract"
import { isRecord } from "./guards"

export async function loadValueResource<T, U = T>(
  store: StorageKind,
  load: () => Promise<LoadResult<T>>,
  map: (value: T) => U = (value) => value as unknown as U
): Promise<BootstrapResource<U>> {
  try {
    return resourceFromLoadResult(store, await load(), map)
  } catch (error) {
    return blockedResource(store, error)
  }
}

function resourceFromLoadResult<T, U = T>(
  store: StorageKind,
  result: LoadResult<T>,
  map: (value: T) => U = (value) => value as unknown as U
): BootstrapResource<U> {
  if (result.status === "blocked") return blockedResource(store, result.issue)
  if (result.status === "recovered") return { health: { store, status: "recovered", source: "backup" }, value: map(result.value) }
  if (result.status === "defaulted") return { health: { store, status: "defaulted", reason: result.reason }, value: map(result.value) }
  return { health: { store, status: "ok" }, value: map(result.value) }
}

export function blockedResource(store: StorageKind, error: unknown): BootstrapResource<never> {
  const reason = storageFailureReason(error)
  return {
    health: {
      store,
      status: "blocked",
      reason,
      message: storageFailureMessage(reason)
    }
  }
}

export function sanitizeHealth(store: StorageKind, health: StorageHealth): StorageHealth {
  if (!health || typeof health !== "object") return blockedResource(store, undefined).health
  if (health.status === "ok") return { store, status: "ok" }
  if (health.status === "recovered") return { store, status: "recovered", source: "backup" }
  if (health.status === "defaulted") {
    return health.reason === "missing" || health.reason === "corrupt"
      ? { store, status: "defaulted", reason: health.reason }
      : blockedResource(store, undefined).health
  }
  if (health.status === "blocked") {
    const reason = isStorageFailureReason(health.reason) ? health.reason : "unavailable"
    return { store, status: "blocked", reason, message: storageFailureMessage(reason) }
  }
  return blockedResource(store, undefined).health
}

function storageFailureReason(error: unknown): StorageFailureReason {
  if (isStorageIssue(error) && isStorageFailureReason(error.reason)) return error.reason
  if (isRecord(error) && "issue" in error && isStorageIssue(error.issue) && isStorageFailureReason(error.issue.reason)) {
    return error.issue.reason
  }
  return "unavailable"
}

function storageFailureMessage(reason: StorageFailureReason): string {
  if (reason === "corrupt") return "Stored data is corrupt."
  if (reason === "permission") return "Stored data cannot be accessed due to permissions."
  if (reason === "recovery-failed") return "Stored data recovery failed."
  if (reason === "conflict") return "Stored data conflicts with unsaved changes."
  return "Stored data is unavailable."
}

function isStorageIssue(value: unknown): value is { reason: string } {
  return isRecord(value) && typeof value.reason === "string"
}

function isStorageFailureReason(value: unknown): value is StorageFailureReason {
  return value === "corrupt" || value === "permission" || value === "unavailable" || value === "recovery-failed" || value === "conflict"
}
