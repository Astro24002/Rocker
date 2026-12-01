import type { LoadResult } from "../storage/storage-result"
import type { StoredWorkspaceDocument } from "../storage/types"

export async function prepareStartupWorkspace(
  snapshots: {
    loadWithStatus(): Promise<LoadResult<StoredWorkspaceDocument>>
    discardSessionRecords(): Promise<void>
  },
  onFailure: (phase: "startup-load" | "startup-discard-sessions", error: unknown) => void
): Promise<LoadResult<StoredWorkspaceDocument>> {
  let result: LoadResult<StoredWorkspaceDocument>
  try {
    result = await snapshots.loadWithStatus()
  } catch (error) {
    onFailure("startup-load", error)
    return blockedWorkspace()
  }
  if (result.status === "blocked" || !result.value.windows.some((window) => window.sessions.length > 0)) return result
  try {
    await snapshots.discardSessionRecords()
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
  } catch (error) {
    onFailure("startup-discard-sessions", error)
    return blockedWorkspace()
  }
}

function blockedWorkspace(): LoadResult<StoredWorkspaceDocument> {
  return { status: "blocked", issue: { store: "workspace", reason: "unavailable", message: "Stored data is unavailable." } }
}
