import type { RuntimeOwner } from "../runtime/owner"

export type SftpEntryType = "file" | "directory" | "symlink" | "other"

export interface SftpDirectoryEntry {
  name: string
  path: string
  type: SftpEntryType
  size?: number
  modifiedAt?: string
  permissions?: number
  uid?: number
  gid?: number
}

export interface SftpDirectory {
  path: string
  entries: SftpDirectoryEntry[]
}

export type LocalLocation =
  | { kind: "desktop" | "downloads" | "documents" | "pictures" | "music" | "videos"; path: string }
  | { kind: "drive"; path: string; label?: string }

export interface LocalListing extends SftpDirectory {
  locations?: LocalLocation[]
  drivesUnavailable?: boolean
}

export type SftpWorkspaceState = "ready" | "disconnected"

export interface SftpWorkspaceInfo {
  workspaceId: string
  hostId: string
  connectionId: string
  state: SftpWorkspaceState
}

export interface SftpUploadSelection {
  selectionId: string
  workspaceId: string
  name: string
  size?: number
  entryType: "file" | "directory"
  remotePath: string
}

export interface SftpDownloadSelection {
  selectionId: string
  workspaceId: string
  name: string
  entryType: "file" | "directory"
  remotePath: string
}

export type RemoteCopyRequest =
  | { sourceWorkspaceId: string; workspaceId: string; sourcePath: string; directory: string }
  | { selectionId: string; choice: "copy" | "overwrite" | "cancel" }

export interface RemoteCopyConflict {
  kind: "conflict"
  selectionId: string
  entryType: "file" | "directory"
  directory: string
  name: string
  copyName: string
}

export type RemoteCopyResult = RemoteCopyConflict | Exclude<SftpTransferStartResult, { kind: "overwrite-required" }>
export type SftpTransferDirection = "upload" | "download" | "move" | "copy"
export type SftpTransferStatus = "queued" | "running" | "completed" | "failed" | "cancelled"

export interface SftpTransferTask {
  verify?: boolean
  verifying?: boolean
  id: string
  workspaceId: string
  hostId: string
  direction: SftpTransferDirection
  name: string
  remotePath: string
  sourcePath?: string
  sourceWorkspaceId?: string
  sourceHostId?: string
  copyAction?: "new" | "copy" | "merge" | "overwrite"
  localPath?: string
  entryType?: "file" | "directory"
  status: SftpTransferStatus
  bytesTransferred: number
  totalBytes?: number
  attempt: number
  error?: string
  createdAt: string
  updatedAt: string
}

export type SftpTransferStartResult =
  | { kind: "skipped" }
  | { kind: "started"; task: SftpTransferTask }
  | { kind: "overwrite-required"; selectionId: string; path: string }

export type SftpRuntimeEvent =
  | { kind: "workspace"; workspace: SftpWorkspaceInfo }
  | { kind: "transfer"; task: SftpTransferTask }

export interface OwnedSftpRuntimeEvent {
  owner: RuntimeOwner
  event: SftpRuntimeEvent
}
