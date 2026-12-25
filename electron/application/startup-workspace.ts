import type { LoadResult } from "../storage/storage-result"
import type { StoredWorkspaceDocument } from "../storage/types"

export async function prepareStartupWorkspace(
  snapshots: {
    loadWithStatus(): Promise<LoadResult<StoredWorkspaceDocument>>
    discardSessionRecords(): Promise<void>
  },
  onFailure: (phase: "startup-load" | "startup-discard-sessions", error: unknown) => void,
  onDiscarded?: (count: number) => void
): Promise<LoadResult<StoredWorkspaceDocument>> {
  let result: LoadResult<StoredWorkspaceDocument>
  try {
    result = await snapshots.loadWithStatus()
  } catch (error) {
    onFailure("startup-load", error)
    return blockedWorkspace()
  }
  if (result.status === "blocked") return result
  const count = result.value.windows.reduce((sum, window) => sum + window.sessions.length, 0)
  if (count === 0) return result
  try {
    await snapshots.discardSessionRecords()
  } catch (error) {
    onFailure("startup-discard-sessions", error)
    return blockedWorkspace()
  }
  onDiscarded?.(count)
  return {
    ...result,
    value: {
      version: result.value.version,
      windows: result.value.windows.map(({ workspaceId, bounds, maximized }) => ({
        workspaceId,
        ...(bounds ? { bounds } : {}),
        maximized,
        sessions: []
      }))
    }
  }
}

function blockedWorkspace(): LoadResult<StoredWorkspaceDocument> {
  return { status: "blocked", issue: { store: "workspace", reason: "unavailable", message: "Stored data is unavailable." } }
}
