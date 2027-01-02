import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowRightLeft,
  Archive,
  ChevronRight,
  Copy,
  Download,
  File,
  Folder,
  FolderPlus,
  Info,
  Laptop,
  RefreshCw,
  RotateCcw,
  Server,
  Square,
  Trash2,
  Upload,
  X
} from "lucide-react"
import { createPortal } from "react-dom"
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode
} from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import { RemoteCopyDialog } from "./RemoteCopyDialog"
import type { RemoteCopyConflict, RemoteCopyRequest, SftpTransferTask } from "../../../electron/sftp/types"
import type { HostProfile } from "../../app/types"
import type { PaneSide } from "../../app/navigation/workspace-navigation"
import { mergeTransfers, useSessionActivity } from "../../app/sessions/use-session-activity"
import { useI18n } from "../../i18n"
import { useLocalDirectory } from "./use-local-directory"
import { SourcePicker } from "./SourcePicker"
import { FileSearch, MatchedName, ModifiedDate } from "./StandaloneFiles"
import { Computer, StandalonePath } from "./StandalonePath"
import type { SftpDirectoryEntry, SftpWorkspaceSession, WorkspaceSessionPatch } from "../terminal/session-state"

interface SftpWorkspacePageProps {
  side?: PaneSide
  single?: boolean
  peerWorkspaceId?: string
  blocked?: string
  onChooseSource?(side: PaneSide, source: HostProfile | "local" | "hosts"): void
  sharedLocal?: ReturnType<typeof useLocalDirectory>
  attached?: boolean
  active?: boolean
  hosts: readonly HostProfile[]
  selectedSession?: SftpWorkspaceSession
  bridge: RockerBridge
  onOpen?(host: HostProfile): void
  onPatch(sessionId: string, patch: WorkspaceSessionPatch): void
  samplePreview?: boolean
}

interface FilePaneEntry {
  id: string
  name: string
  path?: string
  modifiedAt?: string
  size?: number
  kind: "folder" | "file" | "symlink" | "host" | "other"
}

interface PaneBreadcrumbItem {
  id: string
  label: string
}

interface SftpContextMenuPosition {
  x: number
  y: number
}

interface PaneAction {
  id: string
  label: string
  icon: ReactNode
  disabled?: boolean
  separator?: boolean
  onSelect(): void
}

type FileSortColumn = "name" | "modifiedAt" | "size" | "kind"
type FileSortDirection = "ascending" | "descending"

interface FileSortState {
  column: FileSortColumn
  direction: FileSortDirection
}

const fileEntryCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

const localFileDragType = "application/x-rocker-sftp-local-path"
const remoteFileDragType = "application/x-rocker-sftp-remote-path"

interface RemoteDragPayload {
  workspaceId: string
  path: string
  name: string
  kind: "file" | "directory"
}

interface FilePaneProps {
  sourcePicker?: ReactNode
  localBrowser?: ReturnType<typeof useLocalDirectory>
  control?: ReactNode
  id: string
  title: string
  subtitle: string
  titleIcon: ReactNode
  breadcrumbs: readonly PaneBreadcrumbItem[]
  entries: readonly FilePaneEntry[]
  selectedEntryId?: string
  actions: readonly PaneAction[]
  supportsHiddenFileFilter?: boolean
  loading?: boolean
  error?: string
  emptyMessage: string
  onBack?(): void
  onBreadcrumbSelect?(item: PaneBreadcrumbItem): void
  onEntrySelect(entry: FilePaneEntry): void
  onEntryOpen(entry: FilePaneEntry): void
  onPaneContextMenu?(): void
  contextMenuEnabled?: boolean
  onBlankContextMenu?(event: ReactMouseEvent<HTMLDivElement>): void
  onEntryContextMenu?(entry: FilePaneEntry, trigger: HTMLDivElement, point?: { x: number; y: number }): void
  onEntryDragStart?(entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void
  onEntryDragOver?(entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void
  onEntryDrop?(entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void
  showHiddenFiles?: boolean
  onShowHiddenFilesChange?(value: boolean): void
  canDragFolders?: boolean
  movingEntryIds?: ReadonlySet<string>
  onDragEnter?(event: DragEvent<HTMLDivElement>): void
  onDragOver?(event: DragEvent<HTMLDivElement>): void
  onDragLeave?(event: DragEvent<HTMLDivElement>): void
  onDrop?(event: DragEvent<HTMLDivElement>): void
  dropActive?: boolean
}

export function SftpWorkspacePage({ active = true, attached = false, sharedLocal, hosts, selectedSession, bridge, onOpen, onPatch, samplePreview = false,
  side = "right", single = false, peerWorkspaceId, blocked, onChooseSource }: SftpWorkspacePageProps): ReactElement {
  const { t } = useI18n()
  const standalone = Boolean(sharedLocal)
  const ownLocal = useLocalDirectory(bridge, !standalone)
  const setSessionLocalHidden = ownLocal.setShowHidden
  const { localRootPath, localDirectory, navigateLocal, setLocalRefreshNonce, showHidden, setShowHidden } = sharedLocal ?? ownLocal
  const [verify, setVerify] = useState(false)
  const [remoteConflicts, setRemoteConflicts] = useState<(RemoteCopyConflict & { peer: string })[]>([])
  const pendingCopy = remoteConflicts[0]
  const [conflicts, setConflicts] = useState<{ path: string; decide(choice: "skip" | "copy" | true): void }[]>([])
  const conflict = conflicts[0]
  const conflictDialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = conflictDialog.current
    if (!active || !conflict || !dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [active, conflict])
  const decide = (choice: "skip" | "copy" | true) => {
    setConflicts(items => items.slice(1))
    conflict.decide(choice)
  }
  const [selectedLocalId, setSelectedLocalId] = useState<string>()
  useEffect(() => {
    if (sharedLocal?.computer) setSelectedLocalId(undefined)
  }, [sharedLocal?.computer])
  const [selectedRemoteId, setSelectedRemoteId] = useState<string>()
  const [remoteShowHiddenFiles, setRemoteShowHiddenFiles] = useState(false)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const manualRefresh = useRef<string | undefined>(undefined)
  const resolvedListing = useRef<{ id: string; path: string; nonce: number } | undefined>(undefined)
  const [fallbackHome, setFallbackHome] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [dropActivePane, setDropActivePane] = useState<"local" | "remote">()
  const [transfers, setTransfers] = useState<SftpTransferTask[]>([])
  const dismissedDuringSnapshot = useRef<Set<string> | undefined>(undefined)
  useSessionActivity(selectedSession?.id, transfers, onPatch)
  const [propertiesEntry, setPropertiesEntry] = useState<SftpDirectoryEntry>()
  const closeProperties = useCallback((): void => setPropertiesEntry(undefined), [])
  useEffect(() => {
    if (active) return
    closeProperties()
    setDropActivePane(undefined)
  }, [active, closeProperties])

  const remotePath = selectedSession?.browser.path || "."
  const remoteUnavailable = Boolean(selectedSession?.browser.loading || selectedSession?.browser.error)
  const selectedHost = hosts.find((host) => host.id === selectedSession?.hostId)
  const remoteTitle = selectedSession ? selectedHost?.name ?? selectedSession.label : t("workspace.sftp.hosts")
  const connectionState = selectedSession?.state === "connected"
    ? t("workspace.sftp.state.connected")
    : selectedSession?.state === "error"
      ? t("workspace.sftp.state.error")
      : selectedSession?.state === "disconnected"
        ? t("workspace.sftp.state.disconnected")
        : t("workspace.sftp.state.connecting")
  const remoteSubtitle = selectedSession
    ? fallbackHome === remotePath && !remoteUnavailable ? t("session.sftp.directoryUnavailable")
      : [standalone && selectedSession.label !== remoteTitle && selectedSession.label, t("workspace.sftp.protocolSsh"), selectedHost?.username, connectionState].filter(Boolean).join(" · ")
    : t("workspace.sftp.selectHostSubtitle")
  const selectedRemoteEntry = selectedSession?.browser.entries.find((entry) => entry.path === selectedRemoteId)
  const selectedLocalEntry = localDirectory.entries.find((entry) => entry.path === selectedLocalId)
  const activeTransfers = useMemo(
    () => transfers.filter((task) => task.status === "queued" || task.status === "running"),
    [transfers]
  )
  const movingRemoteIds = useMemo(() => new Set(
    activeTransfers
      .filter(task => task.direction !== "upload")
      .map(task => task.direction === "move" || (task.direction === "copy" && task.sourceWorkspaceId === selectedSession?.id)
        ? task.sourcePath : task.remotePath)
      .filter((path): path is string => path !== undefined)
  ), [activeTransfers, selectedSession?.id])
  const busyLocalIds = useMemo(() => new Set(
    activeTransfers
      .filter((task) => task.direction === "upload" || task.direction === "download")
      .map((task) => task.direction === "upload" ? task.sourcePath : task.localPath)
      .filter((path): path is string => path !== undefined)
  ), [activeTransfers])

  const rememberTransfer = (task: SftpTransferTask): void => {
    setTransfers(current => mergeTransfers(current, [task]))
  }

  const dismissTransfer = (task: SftpTransferTask): void => {
    const matches = (item: SftpTransferTask): boolean => item.id === task.id && item.attempt === task.attempt
    void bridge.sftp.dismissTransfer(task.id, task.attempt).then(() => {
      dismissedDuringSnapshot.current?.add(task.id)
      setTransfers(current => current.filter(item => !matches(item)))
    }).catch((reason: unknown) => {
      const message = reason instanceof Error ? reason.message : String(reason)
      setTransfers(current => current.map(item => matches(item) ? { ...item, error: message } : item))
    })
  }

  useEffect(() => {
    if (!selectedSession) return
    // Publishing a resolved absolute path for "." must not start a second read.
    const resolved = resolvedListing.current
    resolvedListing.current = undefined
    if (resolved?.id === selectedSession.id && resolved.path === remotePath && resolved.nonce === refreshNonce) return
    let stale = false
    const terminal = attached && remotePath === "." ? selectedSession.browser.initialTerminal : undefined
    const context = manualRefresh.current === selectedSession.id ? "refresh" : terminal
    manualRefresh.current = undefined
    let requestedPath = remotePath
    onPatch(selectedSession.id, { kind: "sftp", browser: { path: remotePath, loading: true, error: undefined } })
    const opening = context
      ? bridge.sftp.open(selectedSession.id, selectedSession.hostId, context)
      : bridge.sftp.open(selectedSession.id, selectedSession.hostId)
    void opening.then(async (info) => {
      if (stale) return
      if (terminal && info.initialDirectory) requestedPath = info.initialDirectory
      const directory = await bridge.sftp.list(selectedSession.id, requestedPath)
      if (stale) return
      if (directory.path !== remotePath) resolvedListing.current = { id: selectedSession.id, path: directory.path, nonce: refreshNonce }
      setFallbackHome(terminal && requestedPath === "." ? directory.path : undefined)
      onPatch(selectedSession.id, {
        kind: "sftp",
        state: "connected",
        browser: { path: directory.path, initialTerminal: undefined, entries: directory.entries, loading: false, error: undefined }
      })
      setActionError(undefined)
    }).catch((reason: unknown) => {
      if (stale) return
      const message = reason instanceof Error ? reason.message : String(reason)
      if (requestedPath !== remotePath) resolvedListing.current = { id: selectedSession.id, path: requestedPath, nonce: refreshNonce }
      onPatch(selectedSession.id, { kind: "sftp", state: "error", browser: { path: requestedPath, initialTerminal: undefined, entries: [], loading: false, error: message } })
      setActionError(message)
    })
    return () => { stale = true }
  }, [bridge, onPatch, remotePath, refreshNonce, selectedSession?.hostId, selectedSession?.id])

  useEffect(() => {
    let active = true
    if (!selectedSession) {
      setTransfers([])
      return () => { active = false }
    }
    // Only retain exclusions while a pre-dismissal snapshot can still arrive.
    const dismissed = new Set<string>()
    dismissedDuringSnapshot.current = dismissed
    void bridge.sftp.listTransfers(selectedSession.id).then((tasks) => {
      if (!active) return
      const visible = tasks.filter(task => {
        const busySource = task.sourceWorkspaceId === selectedSession.id && (task.status === "queued" || task.status === "running")
        return (task.workspaceId === selectedSession.id || busySource) && !dismissed.has(task.id)
      })
      setTransfers(current => mergeTransfers(current, visible))
    }).catch(() => {
      // Keep live events when the initial snapshot is temporarily unavailable.
    }).finally(() => {
      if (active) dismissedDuringSnapshot.current = undefined
    })
    return () => {
      active = false
      dismissedDuringSnapshot.current = undefined
    }
  }, [bridge, selectedSession?.id])

  useEffect(() => {
    if (!selectedSession) return
    return bridge.events.onSftpEvent((event) => {
      if (event.kind === "workspace" && event.workspace.workspaceId === selectedSession.id) {
        onPatch(selectedSession.id, { kind: "sftp", state: event.workspace.state === "ready" ? "connected" : "disconnected" })
        return
      }
      if (event.kind !== "transfer") return
      if (event.task.sourceWorkspaceId === selectedSession.id) {
        if (event.task.status === "queued" || event.task.status === "running") rememberTransfer(event.task)
        else {
          dismissedDuringSnapshot.current?.add(event.task.id)
          setTransfers(current => current.filter(task => task.id !== event.task.id))
        }
        return
      }
      if (event.task.workspaceId !== selectedSession.id) return
      rememberTransfer(event.task)
      if (event.task.status !== "completed" && event.task.status !== "failed" && event.task.status !== "cancelled") return
      if (event.task.direction !== "download") {
        setRefreshNonce((current) => current + 1)
      } else if (event.task.direction === "download") {
        setLocalRefreshNonce((current) => current + 1)
      }
    })
  }, [bridge, onPatch, selectedSession?.id])

  useEffect(() => {
    setSelectedRemoteId(undefined)
  }, [remotePath, selectedSession?.id])

  useEffect(() => {
    setSessionLocalHidden(false)
    setRemoteShowHiddenFiles(false)
  }, [selectedSession?.id, setSessionLocalHidden])

  useEffect(() => {
    const completedTransfers = transfers.filter((task) => task.status === "completed")
    if (completedTransfers.length === 0) return
    const nextExpiry = Math.min(...completedTransfers.map((task) => Date.parse(task.updatedAt) + 60_000))
    const timeout = window.setTimeout(() => {
      const now = Date.now()
      setTransfers((current) => current.filter((task) => task.status !== "completed" || now - Date.parse(task.updatedAt) < 60_000))
    }, Math.max(0, nextExpiry - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [transfers])

  useEffect(() => {
    if (selectedRemoteId && movingRemoteIds.has(selectedRemoteId)) setSelectedRemoteId(undefined)
  }, [movingRemoteIds, selectedRemoteId])

  useEffect(() => {
    if (selectedLocalId && busyLocalIds.has(selectedLocalId)) setSelectedLocalId(undefined)
  }, [busyLocalIds, selectedLocalId])

  const startCopy = async (direction: "upload" | "download", id: string) => {
    const result = await (verify ? bridge.sftp[direction](id, false, true) : bridge.sftp[direction](id))
    if (result.kind !== "overwrite-required") return result
    const choice = await new Promise<"copy" | "skip" | true>(resolve => {
      setConflicts(items => [...items, { path: result.path, decide: resolve }])
    })
    return bridge.sftp[direction](id, choice, verify)
  }

  const uploadLocalPath = async (localPath: string, targetDirectory = remotePath): Promise<void> => {
    if (!selectedSession) return
    const selection = await bridge.sftp.chooseUpload(selectedSession.id, targetDirectory, localPath)
    if (!selection) return
    const result = await startCopy("upload", selection.selectionId)
    if (result.kind === "started") rememberTransfer({ ...result.task, sourcePath: result.task.sourcePath ?? localPath })
  }

  const startUpload = async (): Promise<void> => {
    if (!selectedSession) return
    try {
      const selection = await bridge.sftp.chooseUpload(selectedSession.id, remotePath)
      if (!selection) return
      const result = await startCopy("upload", selection.selectionId)
      if (result.kind === "started") rememberTransfer(result.task)
      setActionError(undefined)
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const createDirectory = async (): Promise<void> => {
    if (!selectedSession) return
    const name = window.prompt(t("session.sftp.newFolderPrompt"))
    if (!name?.trim()) return
    if (name.includes("/") || name.includes("\u0000")) {
      setActionError(t("session.sftp.invalidName"))
      return
    }
    try {
      await bridge.sftp.mkdir(selectedSession.id, joinSftpPath(remotePath, name))
      setRefreshNonce((current) => current + 1)
      setActionError(undefined)
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const downloadEntry = async (entry: SftpDirectoryEntry | undefined, localTargetDirectory?: string): Promise<void> => {
    if (!selectedSession || !entry || (entry.type !== "file" && entry.type !== "directory")) return
    try {
      const selection = await bridge.sftp.chooseDownload(selectedSession.id, entry.path, entry.name, localTargetDirectory)
      if (!selection) return
      const result = await startCopy("download", selection.selectionId)
      if (result.kind === "started") rememberTransfer({
        ...result.task,
        localPath: result.task.localPath ?? (localTargetDirectory ? joinLocalPath(localTargetDirectory, entry.name) : undefined)
      })
      setActionError(undefined)
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const renameEntry = async (entry: SftpDirectoryEntry | undefined): Promise<void> => {
    if (!selectedSession || !entry) return
    const nextName = window.prompt(t("session.sftp.renamePrompt"), entry.name)
    if (!nextName?.trim() || nextName === entry.name) return
    if (nextName.includes("/") || nextName.includes("\u0000")) {
      setActionError(t("session.sftp.invalidName"))
      return
    }
    try {
      await bridge.sftp.rename(selectedSession.id, entry.path, joinSftpPath(remotePath, nextName))
      setRefreshNonce((current) => current + 1)
      setActionError(undefined)
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const removeEntry = async (entry: SftpDirectoryEntry | undefined): Promise<void> => {
    if (!selectedSession || !entry || (entry.type !== "file" && entry.type !== "directory")) return
    const firstConfirmation = t("session.sftp.removePrompt").replace("{name}", entry.name)
    const secondConfirmation = t("session.sftp.removeConfirmAgain").replace("{name}", entry.name)
    if (!window.confirm(firstConfirmation) || !window.confirm(secondConfirmation)) return
    try {
      await bridge.sftp.remove(selectedSession.id, entry.path, entry.type)
      setSelectedRemoteId(undefined)
      setRefreshNonce((current) => current + 1)
      setActionError(undefined)
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const navigateRemote = (path: string): void => {
    if (!selectedSession || path === remotePath) return
    onPatch(selectedSession.id, { kind: "sftp", browser: { path, loading: true, entries: [], error: undefined } })
  }

  const clearDropOnExit = (event: DragEvent<HTMLDivElement>): void => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropActivePane(undefined)
  }

  const guardExternalDrop = (event: DragEvent<HTMLElement>): void => {
    if (!hasExternalFiles(event.dataTransfer)) return
    // Cancel Chromium's default file navigation even over Local and unconfigured panes.
    event.preventDefault()
    const target = event.target instanceof Element ? event.target : null
    if (active && selectedSession?.state === "connected" && !remoteUnavailable &&
      target?.closest('[data-pane="remote"] .sftp-file-table-body') &&
      !target.closest('[data-entry-kind="folder"][data-moving=true]')) return
    event.stopPropagation()
    event.dataTransfer.dropEffect = "none"
    setDropActivePane(undefined)
  }

  const copyRemote = async (request: RemoteCopyRequest): Promise<void> => {
    setActionError(undefined)
    try {
      const result = await bridge.sftp.copyRemote(request)
      if (result.kind === "conflict" && "sourceWorkspaceId" in request) {
        setRemoteConflicts(items => [...items, { ...result, peer: request.sourceWorkspaceId }])
      } else if (result.kind === "started") {
        rememberTransfer(result.task)
        setSelectedRemoteId(undefined)
      }
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  useEffect(() => {
    if (!active || !pendingCopy || pendingCopy.peer === peerWorkspaceId) return
    setRemoteConflicts(items => items.filter(item => item.selectionId !== pendingCopy.selectionId))
    void bridge.sftp.copyRemote({ selectionId: pendingCopy.selectionId, choice: "cancel" }).catch(() => undefined)
  }, [active, pendingCopy, peerWorkspaceId, bridge])

  const handleRemoteDrop = (event: DragEvent<HTMLDivElement>, targetDirectory = remotePath): void => {
    event.preventDefault()
    setDropActivePane(undefined)
    if (remoteUnavailable) return
    const external = hasExternalFiles(event.dataTransfer)
    const remotePayload = external ? undefined : readRemoteDragPayload(event)
    if (remotePayload) {
      if (remotePayload.workspaceId !== selectedSession?.id) {
        if (active && single && !attached && selectedSession?.state === "connected" && peerWorkspaceId && remotePayload.workspaceId === peerWorkspaceId) {
          void copyRemote({ sourceWorkspaceId: peerWorkspaceId, workspaceId: selectedSession.id, sourcePath: remotePayload.path, directory: targetDirectory })
          return
        }
        setActionError(t("session.sftp.differentHost"))
        return
      }
      const destination = joinSftpPath(targetDirectory, remotePayload.name)
      if (destination === remotePayload.path || destination.startsWith(`${remotePayload.path}/`)) {
        setActionError(t("session.sftp.moveInvalidTarget"))
        return
      }
      void bridge.sftp.move(selectedSession.id, remotePayload.path, destination, remotePayload.kind)
        .then((result) => {
          if (result.kind !== "started") return
          rememberTransfer(result.task)
          setSelectedRemoteId(undefined)
          setActionError(undefined)
        })
        .catch((reason: unknown) => setActionError(reason instanceof Error ? reason.message : String(reason)))
      return
    }
    const paths = external ? externalPaths(event.dataTransfer, bridge) : [event.dataTransfer.getData(localFileDragType)].filter(Boolean)
    if (!selectedSession || paths.length === 0) {
      setActionError(t("session.sftp.dropUnsupported"))
      return
    }
    void (async (): Promise<void> => {
      for (const path of paths) await uploadLocalPath(path, targetDirectory)
      setActionError(undefined)
    })().catch((reason: unknown) => setActionError(reason instanceof Error ? reason.message : String(reason)))
  }

  const handleLocalDrop = (event: DragEvent<HTMLDivElement>, targetDirectory = localDirectory.path): void => {
    event.preventDefault()
    setDropActivePane(undefined)
    if (!targetDirectory || localDirectory.loading || localDirectory.error) return
    const remotePayload = readRemoteDragPayload(event)
    if (!selectedSession || remotePayload?.workspaceId !== selectedSession.id) {
      setActionError(t("session.sftp.dropUnsupported"))
      return
    }
    void downloadEntry({
      name: remotePayload.name,
      path: remotePayload.path,
      type: remotePayload.kind
    }, targetDirectory)
  }

  const handleLocalDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!selectedSession || !hasDataTransferType(event, remoteFileDragType)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = "copy"
  }

  const handleRemoteDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!selectedSession) return
    const hasRemoteEntry = hasDataTransferType(event, remoteFileDragType)
    const hasLocalEntry = hasDataTransferType(event, localFileDragType) || hasDataTransferType(event, "Files")
    if (!hasRemoteEntry && !hasLocalEntry) return
    event.preventDefault()
    const peer = single && hasDataTransferType(event, "application/x-rocker-sftp-" + (side === "left" ? "right" : "left"))
    event.dataTransfer.dropEffect = hasLocalEntry || peer ? "copy" : "move"
  }

  const handleLocalDragStart = (entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void => {
    if ((entry.kind !== "file" && entry.kind !== "folder") || !entry.path || busyLocalIds.has(entry.path)) {
      event.preventDefault()
      return
    }
    event.dataTransfer.effectAllowed = "copy"
    event.dataTransfer.setData(localFileDragType, entry.path)
    event.dataTransfer.setData("text/plain", entry.name)
  }

  const handleRemoteDragStart = (entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void => {
    if (!selectedSession || !entry.path || (entry.kind !== "file" && entry.kind !== "folder") || movingRemoteIds.has(entry.path)) {
      event.preventDefault()
      return
    }
    event.dataTransfer.effectAllowed = "copyMove"
    if (single && peerWorkspaceId) event.dataTransfer.setData("application/x-rocker-sftp-" + side, "1")
    event.dataTransfer.setData(remoteFileDragType, JSON.stringify({
      workspaceId: selectedSession.id,
      path: entry.path,
      name: entry.name,
      kind: entry.kind === "folder" ? "directory" : "file"
    } satisfies RemoteDragPayload))
    event.dataTransfer.setData("text/plain", entry.name)
  }

  const handleRemoteEntryDragOver = (_entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void => {
    handleRemoteDragOver(event)
  }

  const handleRemoteEntryDrop = (entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void => {
    if (entry.kind !== "folder" || !entry.path) {
      event.preventDefault()
      return
    }
    handleRemoteDrop(event, entry.path)
  }

  const handleLocalEntryDragOver = (_entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void => {
    handleLocalDragOver(event)
  }

  const handleLocalEntryDrop = (entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void => {
    if (entry.kind !== "folder" || !entry.path) {
      event.preventDefault()
      return
    }
    event.stopPropagation()
    handleLocalDrop(event, entry.path)
  }

  const handleRemotePaneDrop = (event: DragEvent<HTMLDivElement>): void => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-entry-kind]") : null
    const targetDirectory = target?.dataset.entryKind === "folder" && target.dataset.entryPath ? target.dataset.entryPath : remotePath
    if (targetDirectory !== remotePath && movingRemoteIds.has(targetDirectory)) {
      event.preventDefault()
      setDropActivePane(undefined)
      setActionError(t("session.sftp.busyTransferTarget"))
      return
    }
    handleRemoteDrop(event, targetDirectory)
  }

  const handleLocalPaneDrop = (event: DragEvent<HTMLDivElement>): void => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-entry-kind]") : null
    const targetDirectory = target?.dataset.entryKind === "folder" && target.dataset.entryPath ? target.dataset.entryPath : localDirectory.path
    if (targetDirectory !== localDirectory.path && busyLocalIds.has(targetDirectory)) {
      event.preventDefault()
      setDropActivePane(undefined)
      setActionError(t("session.sftp.busyTransferTarget"))
      return
    }
    handleLocalDrop(event, targetDirectory)
  }

  const localEntries = useMemo<FilePaneEntry[]>(() => [
    ...localDirectory.entries.map((entry) => ({
      id: entry.path,
      name: entry.name,
      path: entry.path,
      modifiedAt: entry.modifiedAt,
      size: entry.type === "directory" ? undefined : entry.size,
      kind: entry.type === "directory" ? "folder" as const : entry.type
    }))
  ], [localDirectory.entries])

  const remoteEntries = useMemo<FilePaneEntry[]>(() => selectedSession
    ? selectedSession.browser.entries.map((entry) => ({
        id: entry.path,
        name: entry.name,
        path: entry.path,
        modifiedAt: entry.modifiedAt,
        size: entry.type === "directory" ? undefined : entry.size,
        kind: entry.type === "directory" ? "folder" : entry.type
      }))
    : standalone ? [] : hosts.map((host) => ({ id: host.id, name: host.name, kind: "host" as const })), [hosts, selectedSession, standalone])

  const localActions = useMemo<PaneAction[]>(() => [
    ...(selectedSession && selectedLocalEntry ? [{
      id: "copy-to-host",
      label: t("workspace.sftp.copyToHost").replace("{host}", remoteTitle),
      icon: <Copy aria-hidden="true" size={14} />,
      disabled: remoteUnavailable || selectedLocalEntry.type !== "file" && selectedLocalEntry.type !== "directory" || busyLocalIds.has(selectedLocalEntry.path),
      onSelect: () => {
        if (selectedLocalEntry.type !== "file" && selectedLocalEntry.type !== "directory") return
        void uploadLocalPath(selectedLocalEntry.path).catch((reason: unknown) => setActionError(reason instanceof Error ? reason.message : String(reason)))
      }
    }] : []),
    {
      id: "refresh",
      label: t("session.sftp.refresh"),
      icon: <RefreshCw aria-hidden="true" size={14} />,
      onSelect: () => setLocalRefreshNonce((current) => current + 1)
    }
  ], [busyLocalIds, remoteTitle, selectedLocalEntry, selectedSession, t, verify])

  const remoteActions = useMemo<PaneAction[]>(() => selectedSession ? [
    {
      id: "refresh",
      label: t("session.sftp.refresh"),
      icon: <RefreshCw aria-hidden="true" size={14} />,
      onSelect: () => {
        manualRefresh.current = selectedSession.id
        setRefreshNonce((current) => current + 1)
      }
    },
    {
      id: "new-folder",
      disabled: remoteUnavailable,
      label: t("session.sftp.newFolder"),
      icon: <FolderPlus aria-hidden="true" size={14} />,
      onSelect: () => void createDirectory()
    },
    ...(selectedRemoteEntry ? [{
      id: "rename",
      label: t("session.sftp.rename"),
      icon: <File aria-hidden="true" size={14} />,
      disabled: !selectedRemoteEntry,
      onSelect: () => void renameEntry(selectedRemoteEntry)
    }, {
      id: "remove",
      label: t("session.sftp.remove"),
      icon: <Trash2 aria-hidden="true" size={14} />,
      disabled: !selectedRemoteEntry || (selectedRemoteEntry.type !== "file" && selectedRemoteEntry.type !== "directory"),
      onSelect: () => void removeEntry(selectedRemoteEntry)
    }] : []),
    {
      id: "upload",
      disabled: remoteUnavailable,
      label: t("session.sftp.upload"),
      icon: <Upload aria-hidden="true" size={14} />,
      separator: true,
      onSelect: () => void startUpload()
    },
    {
      id: "download",
      label: t("session.sftp.download"),
      icon: <Download aria-hidden="true" size={14} />,
      disabled: selectedRemoteEntry?.type !== "file" && selectedRemoteEntry?.type !== "directory",
      onSelect: () => void downloadEntry(selectedRemoteEntry, !single && selectedRemoteEntry?.type === "directory" && !localDirectory.error && !localDirectory.loading && localDirectory.path ? localDirectory.path : undefined)
    },
    ...(selectedRemoteEntry ? [{
      id: "properties",
      label: t("session.sftp.properties"),
      icon: <Info aria-hidden="true" size={14} />,
      onSelect: () => setPropertiesEntry(selectedRemoteEntry)
    }] : [])
  ] : [], [localDirectory.path, localDirectory.error, localDirectory.loading, selectedRemoteEntry, selectedSession, single, t, verify])

  const remoteBreadcrumbs = selectedSession
    ? remotePath === "." ? [{ id: ".", label: "~" }] : pathBreadcrumbs(remotePath)
    : [{ id: "hosts", label: t("workspace.sftp.chooseHost") }]

  const verification = selectedSession && <label className="sftp-show-hidden-toggle" title={t("session.sftp.verify")}>
    <input type="checkbox" aria-label={t("session.sftp.verify")} checked={verify} onChange={event => setVerify(event.target.checked)} />
    <span>{t("session.sftp.verify")}</span>
  </label>
  const localSide = side === "left" ? "right" : "left"
  const root = sharedLocal?.root
  const rootLabel = root?.kind === "drive" ? root.path.slice(0, 2) : t(`workspace.sftp.${root?.kind ?? "desktop"}`)
  const localPane = !single && <FilePane
        key={`local-${selectedSession?.id ?? "hosts"}`}
        id="local"
        control={standalone ? undefined : verification}
        localBrowser={sharedLocal}
        sourcePicker={onChooseSource && <SourcePicker side={localSide} hosts={hosts} value="local" blocked={selectedSession && `host:${selectedSession.hostId}`} onChoose={onChooseSource} />}
        title={t("workspace.sftp.local")}
        subtitle={t("workspace.sftp.localSubtitle")}
        titleIcon={<span className="sftp-local-mark"><Laptop aria-hidden="true" size={15} /></span>}
        breadcrumbs={localDirectory.path ? localPathBreadcrumbs(localDirectory.path, localRootPath.current, rootLabel) : [{ id: "", label: t("workspace.sftp.local") }]}
        entries={localEntries}
        selectedEntryId={selectedLocalId}
        actions={localActions}
        supportsHiddenFileFilter
        showHiddenFiles={showHidden}
        onShowHiddenFilesChange={setShowHidden}
        emptyMessage={t("workspace.sftp.noLocalFiles")}
        loading={localDirectory.loading}
        error={localDirectory.error}
        onBack={localDirectory.path && localRootPath.current && !sameLocalPath(localDirectory.path, localRootPath.current) ? () => navigateLocal(parentLocalPath(localDirectory.path)) : sharedLocal?.openComputer}
        onBreadcrumbSelect={(item) => navigateLocal(item.id)}
        onEntrySelect={(entry) => setSelectedLocalId(entry.id)}
        onPaneContextMenu={() => setSelectedLocalId(undefined)}
        contextMenuEnabled={active}
        onEntryDragStart={handleLocalDragStart}
        canDragFolders
        onEntryDragOver={selectedSession ? handleLocalEntryDragOver : undefined}
        onEntryDrop={selectedSession ? handleLocalEntryDrop : undefined}
        movingEntryIds={busyLocalIds}
        onDragEnter={selectedSession ? (event) => {
          if (!hasDataTransferType(event, remoteFileDragType)) return
          event.preventDefault()
          setDropActivePane("local")
        } : undefined}
        onDragOver={selectedSession ? handleLocalDragOver : undefined}
        onDragLeave={clearDropOnExit}
        onDrop={selectedSession ? handleLocalPaneDrop : undefined}
        dropActive={dropActivePane === "local"}
        onEntryOpen={(entry) => {
          if (entry.kind === "folder" && entry.path) navigateLocal(entry.path)
        }}
      />
  const remotePane = onChooseSource && !selectedSession ? (
    <section key={`empty-${side}`} className="sftp-file-pane sftp-empty-source" aria-label={t(side === "left" ? "workspace.sftp.leftSource" : "workspace.sftp.rightSource")}>
      <div className="source-slot"><SourcePicker side={side} hosts={hosts} value="hosts" blocked={blocked} onChoose={onChooseSource} /></div>
    </section>
  ) : <FilePane
        key={`remote-${selectedSession?.id ?? "hosts"}`}
        id="remote"
        sourcePicker={onChooseSource && <SourcePicker fallback={remoteTitle} side={side} hosts={hosts} blocked={blocked} value={selectedSession ? `host:${selectedSession.hostId}` : "hosts"} onChoose={onChooseSource} />}
        control={selectedSession?.browser.error && remotePath !== "." && <button className="sftp-pane-control" type="button" onClick={() => navigateRemote(".")}>{t("session.sftp.home")}</button>}
        title={remoteTitle}
        subtitle={remoteSubtitle}
        titleIcon={<span className="sftp-remote-mark"><Server aria-hidden="true" size={14} /></span>}
        breadcrumbs={remoteBreadcrumbs}
        entries={remoteEntries}
        selectedEntryId={selectedRemoteId}
        actions={remoteActions}
        supportsHiddenFileFilter={Boolean(selectedSession)}
        showHiddenFiles={remoteShowHiddenFiles}
        onShowHiddenFilesChange={setRemoteShowHiddenFiles}
        loading={selectedSession?.browser.loading}
        error={selectedSession?.browser.error ?? actionError}
        emptyMessage={selectedSession ? t("session.sftp.emptyTitle") : !onOpen && !onChooseSource ? t("bootstrap.blocked")
          : hosts.length ? t("workspace.sftp.selectHost") : t("workspace.sftp.noHosts")}
        onBack={selectedSession && remotePath !== "/" && remotePath !== "." ? () => navigateRemote(parentSftpPath(remotePath)) : undefined}
        onBreadcrumbSelect={(item) => { if (selectedSession) navigateRemote(item.id) }}
        onEntrySelect={(entry) => setSelectedRemoteId(entry.id)}
        onPaneContextMenu={() => setSelectedRemoteId(undefined)}
        contextMenuEnabled={active && Boolean(selectedSession)}
        onEntryOpen={(entry) => {
          if (!selectedSession) {
            const host = hosts.find((candidate) => candidate.id === entry.id)
            if (host && onChooseSource) onChooseSource(side, host)
            else if (host) onOpen?.(host)
            return
          }
          const directory = selectedSession.browser.entries.find((candidate) => candidate.path === entry.id)
          if (directory?.type === "directory") navigateRemote(directory.path)
        }}
        onEntryDragStart={selectedSession ? handleRemoteDragStart : undefined}
        onEntryDragOver={selectedSession ? handleRemoteEntryDragOver : undefined}
        onEntryDrop={selectedSession ? handleRemoteEntryDrop : undefined}
        canDragFolders={Boolean(selectedSession)}
        movingEntryIds={movingRemoteIds}
        onDragEnter={selectedSession ? (event) => {
          if (!hasDataTransferType(event, remoteFileDragType) && !hasDataTransferType(event, localFileDragType) && !hasDataTransferType(event, "Files")) return
          event.preventDefault()
          setDropActivePane("remote")
        } : undefined}
        onDragOver={selectedSession ? handleRemoteDragOver : undefined}
        onDragLeave={clearDropOnExit}
        onDrop={selectedSession ? handleRemotePaneDrop : undefined}
        dropActive={dropActivePane === "remote"}
      />
  return (
    <section className="sftp-workspace-shell" data-standalone={standalone} data-attached={attached}
      onDragEnterCapture={guardExternalDrop} onDragOverCapture={guardExternalDrop} onDropCapture={guardExternalDrop}
      aria-label={samplePreview ? `${t("workspace.sftp.preview")}, ${t("workspace.sftp.sampleData")}` : t("session.sftp.title")}>
      {active && pendingCopy && pendingCopy.peer === peerWorkspaceId && <RemoteCopyDialog key={pendingCopy.selectionId}
        conflict={pendingCopy} host={remoteTitle} decide={choice => {
          setRemoteConflicts(items => items.slice(1))
          void copyRemote({ selectionId: pendingCopy.selectionId, choice })
        }} />}
      {conflict && <dialog className="sftp-conflict" ref={conflictDialog} aria-label={t("session.sftp.overwritePrompt")}
        onCancel={event => { event.preventDefault(); decide("skip") }}>
        <strong>{t("session.sftp.overwritePrompt")}</strong>
        <p dir="auto">{conflict.path}</p>
        <footer>
          <button type="button" onClick={() => decide("skip")}>{t("session.sftp.skip")}</button>
          <button type="button" onClick={() => decide("copy")}>{t("session.sftp.keepBoth")}</button>
          <button type="button" onClick={() => decide(true)}>{t("session.sftp.replace")}</button>
        </footer>
      </dialog>}
      <div className="sftp-workspace-stage">
        <div className="sftp-workspace-page">
          {side === "left" ? [remotePane, localPane] : [localPane, remotePane]}
        </div>
        {active && <SftpTransferFooter
          hosts={hosts}
          transfers={transfers.filter(task => task.workspaceId === selectedSession?.id && isTransferVisible(task))}
          bridge={bridge}
          remoteTitle={remoteTitle}
          onUpdate={rememberTransfer}
          onTaskError={(taskId, message) => setTransfers((current) => current.map((task) => task.id === taskId ? { ...task, error: message } : task))}
          onDismiss={dismissTransfer}
        />}
      </div>
      {active && propertiesEntry ? <SftpPropertiesDialog entry={propertiesEntry} onClose={closeProperties} /> : null}
    </section>
  )
}

export function FilePane({
  sourcePicker,
  localBrowser,
  control,
  id,
  title,
  subtitle,
  titleIcon,
  breadcrumbs,
  entries,
  selectedEntryId,
  actions,
  supportsHiddenFileFilter = false,
  onPaneContextMenu,
  contextMenuEnabled = true,
  loading = false,
  error,
  emptyMessage,
  onBack,
  onBreadcrumbSelect,
  onEntrySelect,
  onEntryOpen,
  showHiddenFiles,
  onShowHiddenFilesChange,
  onEntryDragStart,
  onEntryDragOver,
  onEntryDrop,
  canDragFolders,
  movingEntryIds,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  dropActive = false
}: FilePaneProps): ReactElement {
  const { t } = useI18n()
  const titleId = useId()
  const [ownFilter, setOwnFilter] = useState("")
  const filter = localBrowser?.filter ?? ownFilter
  const setFilter = localBrowser?.setFilter ?? setOwnFilter
  const [uncontrolledShowHiddenFiles, setUncontrolledShowHiddenFiles] = useState(false)
  const showHiddenFilesValue = showHiddenFiles ?? uncontrolledShowHiddenFiles
  const setShowHiddenFiles = onShowHiddenFilesChange ?? setUncontrolledShowHiddenFiles
  const [sort, setSort] = useState<FileSortState>({ column: "name", direction: "ascending" })
  const [contextMenu, setContextMenu] = useState<SftpContextMenuPosition>()
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const contextMenuTriggerRef = useRef<HTMLElement | null>(null)
  const closeContextMenu = useCallback((restoreFocus = true): void => {
    setContextMenu(undefined)
    if (restoreFocus) contextMenuTriggerRef.current?.focus()
  }, [])
  const openContextMenu = useCallback((trigger: HTMLElement, point?: { x: number; y: number }, entry?: FilePaneEntry): void => {
    if (!contextMenuEnabled) return
    if (entry) onEntrySelect(entry)
    else onPaneContextMenu?.()
    contextMenuTriggerRef.current = trigger
    const width = 224
    const height = Math.max(52, actions.length * 32 + 16)
    const bounds = trigger.getBoundingClientRect()
    const x = point?.x ?? bounds.left + 12
    const y = point?.y ?? bounds.bottom
    setContextMenu({
      x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - height - 8))
    })
  }, [actions.length, contextMenuEnabled, onEntrySelect, onPaneContextMenu])
  const deferredFilter = useDeferredValue(filter.trim().toLocaleLowerCase())
  const visibleEntries = useMemo(() => entries
    .filter((entry) => {
      if (supportsHiddenFileFilter && !showHiddenFilesValue && entry.name.startsWith(".")) return false
      return !deferredFilter || entry.name.toLocaleLowerCase().includes(deferredFilter)
    })
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => compareFileEntries(left.entry, right.entry, sort, t) || left.index - right.index)
    .map(({ entry }) => entry), [deferredFilter, entries, showHiddenFilesValue, sort, supportsHiddenFileFilter, t])

  const selectSortColumn = (column: FileSortColumn): void => {
    setSort((current) => ({
      column,
      direction: current.column === column && current.direction === "ascending" ? "descending" : "ascending"
    }))
  }

  useEffect(() => {
    if (!contextMenu) return
    if (!contextMenuEnabled) {
      closeContextMenu(false)
      return
    }
    const focusFrame = window.requestAnimationFrame(() => {
      contextMenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus()
    })
    const dismissOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node && contextMenuRef.current?.contains(event.target)) return
      closeContextMenu(false)
    }
    const handleMenuKeys = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault()
        closeContextMenu()
        return
      }
      const items = Array.from(contextMenuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])
      if (items.length === 0) return
      const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement)
      let nextIndex: number | undefined
      if (event.key === "ArrowDown") nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length
      else if (event.key === "ArrowUp") nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length
      else if (event.key === "Home") nextIndex = 0
      else if (event.key === "End") nextIndex = items.length - 1
      if (nextIndex === undefined) return
      event.preventDefault()
      items[nextIndex]?.focus()
    }
    window.addEventListener("pointerdown", dismissOutside)
    window.addEventListener("keydown", handleMenuKeys)
    return () => {
      window.cancelAnimationFrame(focusFrame)
      window.removeEventListener("pointerdown", dismissOutside)
      window.removeEventListener("keydown", handleMenuKeys)
    }
  }, [closeContextMenu, contextMenu, contextMenuEnabled])

  if (localBrowser?.computer) return <section className="sftp-file-pane" data-pane={id} aria-label={title}>
    <Computer title={title} browser={localBrowser} sourcePicker={sourcePicker} />
  </section>

  return (
    <section className="sftp-file-pane" aria-labelledby={titleId} data-pane={id}>
      <PaneHeader
        sourcePicker={sourcePicker}
        id={titleId}
        title={title}
        subtitle={subtitle}
        icon={titleIcon}
        filter={filter}
        loading={loading}
        refresh={actions.find(action => action.id === 'refresh')}
        onFilterChange={setFilter}
        showHiddenFiles={showHiddenFilesValue}
        onShowHiddenFilesChange={setShowHiddenFiles}
        showHiddenFilesControl={supportsHiddenFileFilter}
      />
      {sourcePicker ? <StandalonePath title={title} items={breadcrumbs} onBack={onBack} onSelect={onBreadcrumbSelect}
        onComputer={localBrowser?.openComputer} control={control} /> :
        <PaneBreadcrumb items={breadcrumbs} onBack={onBack} onSelect={onBreadcrumbSelect} control={control} />}
      <FileTableHeader sort={sort} onSort={selectSortColumn} />
      <FileTableBody
        search={deferredFilter}
        entries={visibleEntries}
        selectedEntryId={selectedEntryId}
        loading={loading}
        error={error}
        emptyMessage={deferredFilter ? t("workspace.sftp.noMatches") : emptyMessage}
        onEntrySelect={onEntrySelect}
        onEntryOpen={onEntryOpen}
        onEntryDragStart={onEntryDragStart}
        onEntryDragOver={onEntryDragOver}
        onEntryDrop={onEntryDrop}
        canDragFolders={canDragFolders}
        movingEntryIds={movingEntryIds}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        dropActive={dropActive}
        contextMenuEnabled={contextMenuEnabled}
        onBlankContextMenu={(event) => openContextMenu(event.currentTarget, { x: event.clientX, y: event.clientY })}
        onEntryContextMenu={(entry, trigger, point) => openContextMenu(trigger, point, entry)}
      />
      {contextMenuEnabled && contextMenu ? createPortal(
        <div
          aria-label={`${title} ${t("workspace.sftp.actions")}`}
          className="terminal-context-menu sftp-context-menu"
          onContextMenu={(event) => event.preventDefault()}
          onKeyDown={(event) => { if (event.key === "Tab") closeContextMenu() }}
          ref={contextMenuRef}
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          tabIndex={-1}
        >
          {actions.map((action) => (
            <button
              className={`${action.separator ? "has-separator " : ""}${action.id === "remove" ? "sftp-context-danger" : ""}`.trim() || undefined}
              disabled={action.disabled || (action.id === 'refresh' && loading)}
              key={action.id}
              onClick={() => { closeContextMenu(false); action.onSelect() }}
              role="menuitem"
              tabIndex={-1}
              type="button"
            >
              {action.icon}<span>{action.label}</span>
            </button>
          ))}
        </div>,
        document.body
      ) : null}
    </section>
  )
}

function PaneHeader({
  sourcePicker,
  id,
  title,
  subtitle,
  icon,
  filter,
  loading,
  refresh,
  onFilterChange,
  showHiddenFiles,
  onShowHiddenFilesChange,
  showHiddenFilesControl
}: {
  sourcePicker?: ReactNode
  id: string
  title: string
  subtitle: string
  icon: ReactNode
  filter: string
  loading: boolean
  refresh?: PaneAction
  onFilterChange(value: string): void
  showHiddenFiles: boolean
  onShowHiddenFilesChange(value: boolean): void
  showHiddenFilesControl: boolean
}): ReactElement {
  const { t } = useI18n()
  const hiddenLabel = t('workspace.sftp.showHiddenFiles')

  return (
    <header className="sftp-pane-titlebar">
      {sourcePicker ? <div className="source-slot" role="heading" aria-level={2} aria-label={title} id={id}>{sourcePicker}</div> : <div className="sftp-pane-title">
        {icon}
        <div className="sftp-pane-copy">
          <h2 id={id} title={title}>{title}</h2>
          <span title={subtitle}>{subtitle}</span>
        </div>
      </div>}
      <div className="sftp-pane-controls">
        {refresh && <button type="button" className="sftp-refresh" aria-label={`${title}: ${refresh.label}`}
          title={refresh.label} aria-busy={loading} aria-disabled={loading || refresh.disabled}
          onClick={() => { if (!loading && !refresh.disabled) refresh.onSelect() }}>
          <RefreshCw aria-hidden="true" size={16} />
        </button>}
        {showHiddenFilesControl && <button type="button" className="text-switch" role="switch"
          aria-label={`${title}: ${hiddenLabel}`} title={hiddenLabel} aria-checked={showHiddenFiles}
          onClick={() => onShowHiddenFilesChange(!showHiddenFiles)}>
          <span>{t('workspace.sftp.hiddenFiles')}</span>
          <i aria-hidden="true" />
        </button>}
        <FileSearch title={title} query={filter} change={onFilterChange} hosts={!showHiddenFilesControl} />
      </div>
    </header>
  )
}

function PaneBreadcrumb({ items, onBack, onSelect, control }: { items: readonly PaneBreadcrumbItem[]; onBack?(): void; onSelect?(item: PaneBreadcrumbItem): void; control?: ReactNode }): ReactElement {
  const { t } = useI18n()
  return (
    <nav className="sftp-pane-breadcrumb" aria-label={t("workspace.sftp.pathNavigation")}>
      <button aria-label={t("workspace.sftp.back")} disabled={!onBack} type="button" onClick={onBack}>
        <ArrowLeft aria-hidden="true" size={15} />
      </button>
      <ol>
        {items.map((item, index) => <li key={item.id}>
          {index > 0 ? <ChevronRight aria-hidden="true" size={12} /> : null}
          <button aria-current={index === items.length - 1 ? "location" : undefined} disabled={!onSelect || index === items.length - 1} type="button" onClick={() => onSelect?.(item)}>{item.label}</button>
        </li>)}
      </ol>
      {control && <div className="sftp-path-control">{control}</div>}
    </nav>
  )
}

function FileTableHeader({ sort, onSort }: { sort: FileSortState; onSort(column: FileSortColumn): void }): ReactElement {
  const { t } = useI18n()
  const columns: readonly { key: FileSortColumn; label: string }[] = [
    { key: "name", label: t("session.sftp.column.name") },
    { key: "modifiedAt", label: t("session.sftp.column.dateModified") },
    { key: "size", label: t("session.sftp.column.size") },
    { key: "kind", label: t("session.sftp.column.kind") }
  ]
  return (
    <div className="sftp-file-table-header" role="row">
      {columns.map(({ key, label }) => {
        const active = sort.column === key
        const direction = active ? sort.direction : "none"
        return <span aria-sort={direction} key={key} role="columnheader" title={label}>
          <button className="sftp-file-sort-button" onClick={() => onSort(key)} type="button">
            <span>{label}</span>
            {active ? sort.direction === "ascending" ? <ArrowUp aria-hidden="true" size={13} /> : <ArrowDown aria-hidden="true" size={13} /> : null}
          </button>
        </span>
      })}
    </div>
  )
}

function FileTableBody({
  search,
  entries,
  selectedEntryId,
  loading,
  error,
  emptyMessage,
  onEntrySelect,
  onEntryOpen,
  onEntryDragStart,
  onEntryDragOver,
  onEntryDrop,
  canDragFolders,
  movingEntryIds,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  dropActive,
  contextMenuEnabled,
  onBlankContextMenu,
  onEntryContextMenu
}: Omit<FilePaneProps, "id" | "title" | "subtitle" | "titleIcon" | "breadcrumbs" | "actions" | "onBack" | "onBreadcrumbSelect" | "showHiddenFiles" | "onShowHiddenFilesChange"> & { search: string }): ReactElement {
  const { t } = useI18n()
  return (
    <div
      className="sftp-file-table-body"
      data-drop-active={dropActive || undefined}
      role="rowgroup"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onContextMenu={(event) => {
        if (!contextMenuEnabled) return
        event.preventDefault()
        onBlankContextMenu?.(event)
      }}
    >
      {error ? <div className="sftp-pane-message" role="alert">{error}</div> : null}
      {loading ? <div className="sftp-pane-message" role="status">{t("session.sftp.loading")}</div> : null}
      {!loading && entries.length === 0 ? <div className="sftp-pane-message">{emptyMessage}</div> : null}
      {!loading && entries.map((entry) => (
        <FileRow
          search={search}
          entry={entry}
          key={entry.id}
          selected={entry.id === selectedEntryId}
          onSelect={() => onEntrySelect(entry)}
          onOpen={() => onEntryOpen(entry)}
          onDragStart={onEntryDragStart}
          onDragOver={onEntryDragOver}
          onDrop={onEntryDrop}
          onContextMenuRequest={contextMenuEnabled ? onEntryContextMenu : undefined}
          canDragFolders={canDragFolders}
          moving={movingEntryIds?.has(entry.path ?? entry.id) ?? false}
        />
      ))}
    </div>
  )
}

function FileRow({ entry, search, selected, onSelect, onOpen, onDragStart, onDragOver, onDrop, onContextMenuRequest, canDragFolders = false, moving = false }: {
  entry: FilePaneEntry
  search?: string
  selected: boolean
  onSelect(): void
  onOpen(): void
  onDragStart?(entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void
  onDragOver?(entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void
  onDrop?(entry: FilePaneEntry, event: DragEvent<HTMLDivElement>): void
  onContextMenuRequest?(entry: FilePaneEntry, trigger: HTMLDivElement, point?: { x: number; y: number }): void
  canDragFolders?: boolean
  moving?: boolean
}): ReactElement {
  const { t } = useI18n()
  const kindLabel = getFileEntryKindLabel(entry, t)
  const isFolder = entry.kind === "folder" || entry.kind === "host"
  const isArchive = entry.kind === "file" && kindLabel === "Archive"
  const canDrop = onDrop !== undefined && entry.kind === "folder"
  const canDrag = !moving && onDragStart !== undefined && entry.path !== undefined && (entry.kind === "file" || (canDragFolders && entry.kind === "folder"))
  return (
    <div
      aria-selected={selected}
      aria-disabled={moving || undefined}
      className="sftp-file-row"
      data-kind={entry.kind}
      data-entry-kind={entry.kind}
      data-entry-path={entry.path}
      data-moving={moving || undefined}
      draggable={canDrag}
      role="row"
      tabIndex={moving ? -1 : 0}
      aria-haspopup={onContextMenuRequest ? "menu" : undefined}
      onContextMenu={(event) => {
        if (!onContextMenuRequest) return
        event.preventDefault()
        event.stopPropagation()
        if (moving) return
        onContextMenuRequest(entry, event.currentTarget, { x: event.clientX, y: event.clientY })
      }}
      onClick={() => { if (!moving) onSelect() }}
      onDoubleClick={() => { if (!moving) onOpen() }}
      onDragStart={(event) => { if (moving) event.preventDefault(); else onDragStart?.(entry, event) }}
      onDragOver={(event) => {
        if (!canDrop || moving) return
        onDragOver?.(entry, event)
      }}
      onDrop={(event) => {
        if (!canDrop || moving) return
        event.preventDefault()
        event.stopPropagation()
        onDrop?.(entry, event)
      }}
      onKeyDown={(event) => {
        if (moving) return
        const opensContextMenu = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)
        if (opensContextMenu && onContextMenuRequest) {
          event.preventDefault()
          onContextMenuRequest(entry, event.currentTarget)
          return
        }
        if (event.key === "Enter") {
          event.preventDefault()
          onOpen()
        }
      }}
    >
      <span className="sftp-file-name" role="cell">{entry.kind === "host" ? <Server aria-hidden="true" size={17} /> : isFolder ? <Folder aria-hidden="true" size={17} /> : isArchive ? <Archive aria-hidden="true" size={16} /> : <File aria-hidden="true" size={16} />}
        {search ? <MatchedName name={entry.name} query={search} /> : <span>{entry.name}</span>}
      </span>
      <span className="sftp-file-meta" role="cell"><ModifiedDate value={entry.modifiedAt} /></span>
      <span className="sftp-file-meta" role="cell">{isFolder ? "-" : formatFileSize(entry.size)}</span>
      <span className="sftp-file-meta" role="cell">{kindLabel}</span>
    </div>
  )
}

function SftpTransferFooter({ transfers, bridge, hosts, remoteTitle, onUpdate, onTaskError, onDismiss }: {
  hosts: readonly HostProfile[]
  transfers: readonly SftpTransferTask[]
  bridge: RockerBridge
  remoteTitle: string
  onUpdate(task: SftpTransferTask): void
  onTaskError(taskId: string, message: string): void
  onDismiss(task: SftpTransferTask): void
}): ReactElement | null {
  const { t } = useI18n()
  const orderedTransfers = [...transfers].sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  const [primaryTaskId, setPrimaryTaskId] = useState<string>()
  const [taskListOpen, setTaskListOpen] = useState(false)
  const [taskListPosition, setTaskListPosition] = useState<{ left: number; top: number }>()
  const taskListRef = useRef<HTMLDivElement>(null)
  const taskListTriggerRef = useRef<HTMLButtonElement>(null)
  const primaryTask = orderedTransfers.find((task) => task.id === primaryTaskId) ?? orderedTransfers[0]
  const positionTaskList = useCallback((): void => {
    const trigger = taskListTriggerRef.current
    if (!trigger) return
    const bounds = trigger.getBoundingClientRect()
    const width = Math.min(460, window.innerWidth - 24)
    setTaskListPosition({
      left: Math.max(12, Math.min(bounds.right - width, window.innerWidth - width - 12)),
      top: Math.max(12, bounds.top - 352)
    })
  }, [])

  useEffect(() => {
    if (!primaryTask) {
      setPrimaryTaskId(undefined)
    } else if (primaryTaskId !== primaryTask.id) {
      setPrimaryTaskId(primaryTask.id)
    }
  }, [primaryTask, primaryTaskId])

  useEffect(() => {
    if (!taskListOpen) return
    if (orderedTransfers.length < 2) {
      setTaskListOpen(false)
      return
    }
    positionTaskList()
    const dismissOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node && (taskListRef.current?.contains(event.target) || taskListTriggerRef.current?.contains(event.target))) return
      setTaskListOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return
      event.preventDefault()
      setTaskListOpen(false)
      taskListTriggerRef.current?.focus()
    }
    window.addEventListener("pointerdown", dismissOutside)
    window.addEventListener("keydown", handleKeyDown)
    window.addEventListener("resize", positionTaskList)
    window.addEventListener("scroll", positionTaskList, true)
    return () => {
      window.removeEventListener("pointerdown", dismissOutside)
      window.removeEventListener("keydown", handleKeyDown)
      window.removeEventListener("resize", positionTaskList)
      window.removeEventListener("scroll", positionTaskList, true)
    }
  }, [positionTaskList, taskListOpen, orderedTransfers.length])

  if (!primaryTask) return null
  const statusLabel = getTransferStatusLabel(primaryTask, t)
  const operationLabel = getTransferOperationLabel(primaryTask, t)
  const progress = getTransferProgress(primaryTask)
  const terminal = primaryTask.status === "completed" || primaryTask.status === "failed" || primaryTask.status === "cancelled"
  const description = getTransferRoute(primaryTask, remoteTitle, hosts)
  const dismissLabel = (task: SftpTransferTask): string => t(task.status === "completed" ? "session.sftp.dismissTransfer" : "session.sftp.dismissRetry")
  const retry = (task: SftpTransferTask): void => {
    void bridge.sftp.retryTransfer(task.id).then((result) => {
      if (result.kind === "started") onUpdate(result.task)
    }).catch((reason: unknown) => onTaskError(task.id, reason instanceof Error ? reason.message : String(reason)))
  }
  const cancel = (task: SftpTransferTask): void => {
    void bridge.sftp.cancelTransfer(task.id).catch((reason: unknown) => onTaskError(task.id, reason instanceof Error ? reason.message : String(reason)))
  }

  return (
    <footer className="sftp-transfer-footer" aria-label={t("session.sftp.transfers")}>
      <div className="sftp-transfer-task" data-direction={primaryTask.direction} data-status={primaryTask.status}>
        <span aria-hidden="true" className="sftp-transfer-status-dot" />
        {primaryTask.direction === "upload" || primaryTask.direction === "copy" ? <Copy aria-hidden="true" size={15} /> : primaryTask.direction === "move" ? <ArrowRightLeft aria-hidden="true" size={15} /> : <Download aria-hidden="true" size={15} />}
        <strong>{operationLabel}</strong>
        <span className="sftp-transfer-description" title={description}>{description}</span>
        <span className="sftp-transfer-progress-track" role="progressbar" aria-label={`${primaryTask.name} ${statusLabel}`} aria-valuemin={0} aria-valuemax={100} {...(progress === undefined ? {} : { "aria-valuenow": progress })}>
          <span className={terminal ? undefined : progress === undefined ? "is-indeterminate" : undefined} style={terminal ? { width: "100%" } : progress === undefined ? undefined : { width: `${progress}%` }} />
        </span>
        <span className="sftp-transfer-task-status">{progress === undefined || terminal || primaryTask.verifying ? statusLabel : `${progress}%`}</span>
        {primaryTask.error ? <span className="sftp-transfer-error" role="alert" title={primaryTask.error}>{primaryTask.error}</span> : null}
        {orderedTransfers.length > 1 ? (
          <button
            aria-expanded={taskListOpen}
            aria-label={`${t("session.sftp.openTaskList")}: ${orderedTransfers.length}`}
            className="sftp-transfer-task-count"
            ref={taskListTriggerRef}
            title={t("session.sftp.openTaskList")}
            type="button"
            onClick={() => {
              if (taskListOpen) setTaskListOpen(false)
              else {
                positionTaskList()
                setTaskListOpen(true)
              }
            }}
          >{t("session.sftp.taskCount").replace("{count}", String(orderedTransfers.length))}</button>
        ) : null}
        {(primaryTask.status === "failed" || primaryTask.status === "cancelled") ? <button aria-label={t("session.sftp.retryTransfer")} className="sftp-transfer-task-action" title={t("session.sftp.retryTransfer")} type="button" onClick={() => retry(primaryTask)}><RotateCcw aria-hidden="true" size={15} /></button> : null}
        {primaryTask.status === "queued" || primaryTask.status === "running" ? <button aria-label={t("session.sftp.cancelTransfer")} className="sftp-transfer-task-action" title={t("session.sftp.cancelTransfer")} type="button" onClick={() => cancel(primaryTask)}><Square aria-hidden="true" size={13} /></button> : null}
        {terminal ? <button aria-label={dismissLabel(primaryTask)} className="sftp-transfer-task-action" title={dismissLabel(primaryTask)} type="button" onClick={() => onDismiss(primaryTask)}><X aria-hidden="true" size={15} /></button> : null}
      </div>
      {taskListOpen && taskListPosition ? createPortal(
        <div aria-label={t("session.sftp.transferTaskList")} className="sftp-transfer-task-popover" ref={taskListRef} role="region" style={{ left: taskListPosition.left, top: taskListPosition.top }}>
          <div className="sftp-transfer-list-heading">
            <strong>{t("session.sftp.transferTaskList")}</strong>
            <button aria-label={t("session.sftp.closeDialog")} className="sftp-transfer-task-action" type="button" onClick={() => setTaskListOpen(false)}><X aria-hidden="true" size={15} /></button>
          </div>
          {orderedTransfers.map((task) => {
            const taskProgress = getTransferProgress(task)
            const taskIsTerminal = task.status === "completed" || task.status === "failed" || task.status === "cancelled"
            return <article className={`sftp-transfer-list-item${task.error ? " has-error" : ""}`} data-selected={task.id === primaryTask.id || undefined} data-status={task.status} key={task.id}>
              <button aria-pressed={task.id === primaryTask.id} className="sftp-transfer-list-select" type="button" onClick={() => { setPrimaryTaskId(task.id); setTaskListOpen(false); taskListTriggerRef.current?.focus() }}>
                <strong>{getTransferOperationLabel(task, t)} · {task.name}</strong>
                <span>{getTransferRoute(task, remoteTitle, hosts)}</span>
                <span className="sftp-transfer-list-status">{getTransferStatusLabel(task, t)}{taskProgress === undefined ? "" : ` · ${taskProgress}%`}</span>
                <span aria-hidden="true" className="sftp-transfer-list-progress"><span className={taskIsTerminal ? undefined : taskProgress === undefined ? "is-indeterminate" : undefined} style={taskIsTerminal ? { width: "100%" } : taskProgress === undefined ? undefined : { width: `${taskProgress}%` }} /></span>
              </button>
              {task.error ? <p className="sftp-transfer-list-error" role="alert">{task.error}</p> : null}
              <div className="sftp-transfer-list-actions">
                {task.status === "queued" || task.status === "running" ? <button className="sftp-transfer-task-action" aria-label={`${t("session.sftp.cancelTransfer")}: ${task.name}`} title={t("session.sftp.cancelTransfer")} type="button" onClick={() => cancel(task)}><Square aria-hidden="true" size={13} /></button> : null}
                {task.status === "failed" || task.status === "cancelled" ? <button className="sftp-transfer-task-action" aria-label={`${t("session.sftp.retryTransfer")}: ${task.name}`} title={t("session.sftp.retryTransfer")} type="button" onClick={() => retry(task)}><RotateCcw aria-hidden="true" size={15} /></button> : null}
                {taskIsTerminal ? <button className="sftp-transfer-task-action" aria-label={`${dismissLabel(task)}: ${task.name}`} title={dismissLabel(task)} type="button" onClick={() => onDismiss(task)}><X aria-hidden="true" size={15} /></button> : null}
              </div>
            </article>
          })}
        </div>,
        document.body
      ) : null}
    </footer>
  )
}

function isTransferVisible(task: SftpTransferTask): boolean {
  if (task.status === "queued" || task.status === "running" || task.status === "failed" || task.status === "cancelled") return true
  if (task.status !== "completed") return false
  return Date.now() - Date.parse(task.updatedAt) < 60_000
}

function getTransferOperationLabel(task: SftpTransferTask, t: ReturnType<typeof useI18n>["t"]): string {
  if (task.direction === "upload" || task.direction === "copy") return task.entryType === "directory" ? t("session.sftp.copyFolder") : t("session.sftp.copy")
  if (task.direction === "move") return task.entryType === "directory" ? t("session.sftp.moveFolder") : t("session.sftp.move")
  return task.entryType === "directory" ? t("session.sftp.downloadFolder") : t("session.sftp.download")
}

function getTransferStatusLabel(task: SftpTransferTask, t: ReturnType<typeof useI18n>["t"]): string {
  if (task.status === "queued") return t("session.sftp.transferStatus.queued")
  if (task.status === "completed") {
    if (task.copyAction === "merge") return t("session.sftp.merged")
    if (task.copyAction === "copy") return t("session.sftp.savedCopy")
    if (task.copyAction === "overwrite") return t("session.sftp.overwritten")
    return t("session.sftp.transferStatus.completed")
  }
  if (task.status === "failed") return t("session.sftp.transferStatus.failed")
  if (task.status === "cancelled") return t("session.sftp.transferStatus.cancelled")
  if (task.verifying) return t("session.sftp.verifying")
  return task.direction === "move" ? t("session.sftp.transferStatus.moving") : t("session.sftp.transferStatus.running")
}

function getTransferProgress(task: SftpTransferTask): number | undefined {
  return task.totalBytes && task.totalBytes > 0 ? Math.min(100, Math.round(task.bytesTransferred / task.totalBytes * 100)) : undefined
}

function getTransferRoute(task: SftpTransferTask, remoteTitle: string, hosts: readonly HostProfile[]): string {
  if (task.direction === "copy") {
    const source = hosts.find(host => host.id === task.sourceHostId)
    return `${source ? source.name + ":" : ""}${task.sourcePath ?? task.name} → ${remoteTitle}:${task.remotePath}`
  }
  if (task.direction === "move") return `${remoteTitle}:${task.sourcePath ?? task.name} → ${remoteTitle}:${task.remotePath}`
  if (task.direction === "download") return `${remoteTitle}:${task.remotePath} → ${task.localPath ?? task.name}`
  return `${task.sourcePath ?? task.name} → ${remoteTitle}:${task.remotePath}`
}

function SftpPropertiesDialog({ entry, onClose }: { entry: SftpDirectoryEntry; onClose(): void }): ReactElement {
  const { t } = useI18n()
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const kind = entry.type === "directory"
    ? t("session.sftp.kind.folder")
    : entry.type === "file"
      ? t("session.sftp.kind.file")
      : entry.type === "symlink"
        ? t("session.sftp.kind.symlink")
        : t("session.sftp.kind.other")
  const properties: Array<[string, string]> = [
    [t("session.sftp.propertyPath"), entry.path],
    [t("session.sftp.propertyType"), kind],
    ...(entry.modifiedAt ? [[t("session.sftp.propertyModified"), formatModifiedAt(entry.modifiedAt, t("workspace.sftp.today"), t("workspace.sftp.yesterday"))] as [string, string]] : []),
    ...(entry.size === undefined ? [] : [[t("session.sftp.propertySize"), formatFileSize(entry.size)] as [string, string]]),
    ...(entry.permissions === undefined ? [] : [[t("session.sftp.propertyPermissions"), `0${(entry.permissions & 0o7777).toString(8).padStart(3, "0")}`] as [string, string]]),
    ...(entry.uid === undefined ? [] : [["UID", String(entry.uid)] as [string, string]]),
    ...(entry.gid === undefined ? [] : [["GID", String(entry.gid)] as [string, string]])
  ]

  useEffect(() => {
    closeButtonRef.current?.focus()
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onClose()
      } else if (event.key === "Tab") {
        event.preventDefault()
        closeButtonRef.current?.focus()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [onClose])

  return createPortal(
    <div className="sftp-properties-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) onClose() }}>
      <section aria-labelledby="sftp-properties-title" aria-modal="true" className="sftp-properties-dialog" role="dialog">
        <header className="sftp-properties-header">
          <div><span>{t("session.sftp.properties")}</span><h2 id="sftp-properties-title">{entry.name}</h2></div>
          <button aria-label={t("session.sftp.closeDialog")} className="sftp-transfer-task-action" ref={closeButtonRef} type="button" onClick={onClose}><X aria-hidden="true" size={16} /></button>
        </header>
        <dl className="sftp-properties-list">
          {properties.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </section>
    </div>,
    document.body
  )
}

function readRemoteDragPayload(event: DragEvent<HTMLDivElement>): RemoteDragPayload | undefined {
  const raw = event.dataTransfer.getData(remoteFileDragType)
  if (!raw) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (!isRemoteDragPayload(value)) return undefined
    return value
  } catch {
    return undefined
  }
}

function hasDataTransferType(event: DragEvent<HTMLDivElement>, type: string): boolean {
  return Array.from(event.dataTransfer.types).includes(type)
}

function joinLocalPath(directory: string, name: string): string {
  const separator = directory.includes("\\") ? "\\" : "/"
  return `${directory.replace(/[\\/]+$/, "")}${separator}${name}`
}

function isRemoteDragPayload(value: unknown): value is RemoteDragPayload {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.workspaceId === "string" && typeof candidate.path === "string" && typeof candidate.name === "string" && (candidate.kind === "file" || candidate.kind === "directory")
}

function pathBreadcrumbs(path: string): PaneBreadcrumbItem[] {
  const normalized = normalizeSftpPath(path)
  const parts = normalized.split("/").filter(Boolean)
  if (parts.length === 0) return [{ id: "/", label: "/" }]
  const breadcrumbs: PaneBreadcrumbItem[] = []
  let current = ""
  for (const part of parts) {
    current += `/${part}`
    breadcrumbs.push({ id: current, label: part })
  }
  return breadcrumbs
}

function localPathBreadcrumbs(path: string, rootPath: string | undefined, rootLabel: string): PaneBreadcrumbItem[] {
  if (rootPath && !sameLocalPath(path, rootPath)) {
    const separator = path.includes("\\") ? "\\" : "/"
    const normalizedRoot = rootPath.replace(/[\\/]+$/, "")
    const normalizedPath = path.replace(/[\\/]+$/, "")
    const prefix = `${normalizedRoot}${separator}`
    const comparablePath = separator === "\\" ? normalizedPath.toLowerCase() : normalizedPath
    const comparablePrefix = separator === "\\" ? prefix.toLowerCase() : prefix
    if (comparablePath.startsWith(comparablePrefix)) {
      const tail = normalizedPath.slice(normalizedRoot.length + 1).split(/[\\/]+/).filter(Boolean)
      const breadcrumbs: PaneBreadcrumbItem[] = [{ id: rootPath, label: rootLabel }]
      let current = rootPath
      for (const part of tail) {
        current = `${current.replace(/[\\/]+$/, "")}${separator}${part}`
        breadcrumbs.push({ id: current, label: part })
      }
      return breadcrumbs
    }
  }
  if (rootPath && sameLocalPath(path, rootPath)) return [{ id: rootPath, label: rootLabel }]
  if (!path.includes("\\")) return pathBreadcrumbs(path)
  const normalized = path.replace(/[\\/]+$/, "")
  const drive = normalized.match(/^[A-Za-z]:/)?.[0]
  const parts = normalized.slice(drive?.length ?? 0).split(/[\\/]+/).filter(Boolean)
  const separator = "\\"
  const root = drive ? `${drive}${separator}` : separator
  const breadcrumbs: PaneBreadcrumbItem[] = [{ id: root, label: drive ?? separator }]
  let current = root
  for (const part of parts) {
    current = `${current.replace(/[\\/]+$/, "")}${separator}${part}`
    breadcrumbs.push({ id: current, label: part })
  }
  return breadcrumbs
}

function sameLocalPath(left: string, right: string): boolean {
  const normalize = (path: string): string => path.replace(/[\\/]+$/, "").toLowerCase()
  return normalize(left) === normalize(right)
}

function parentLocalPath(path: string): string {
  if (!path.includes("\\")) return parentSftpPath(path)
  const normalized = path.replace(/[\\/]+$/, "")
  if (/^[A-Za-z]:$/.test(normalized)) return `${normalized}\\`
  const index = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"))
  if (index <= 2 && /^[A-Za-z]:/.test(normalized)) return `${normalized.slice(0, 2)}\\`
  return normalized.slice(0, index) || "\\"
}

function normalizeSftpPath(value: string): string {
  return value.startsWith("/") ? value : `/${value}`
}

function parentSftpPath(value: string): string {
  const normalized = normalizeSftpPath(value)
  if (normalized === "/") return "/"
  const parent = normalized.slice(0, normalized.lastIndexOf("/"))
  return parent || "/"
}

function joinSftpPath(directory: string, name: string): string {
  const base = directory.replace(/\/$/, "")
  return `${base || "/"}/${name}`.replace(/^\/\//, "/")
}

function hasExternalFiles(data: DataTransfer): boolean {
  return Boolean(data.files?.length || data.types?.includes("Files"))
}

function externalPaths(data: DataTransfer, bridge: RockerBridge): string[] {
  // The drag store is only readable during drop. Resolve the whole batch before queuing any file.
  const paths = new Set<string>()
  try {
    for (const file of Array.from(data.files)) {
      const path = bridge.sftp.getPathForFile?.(file)
      if (!path?.trim()) return []
      paths.add(path)
    }
  } catch {
    return []
  }
  return [...paths]
}

function compareFileEntries(left: FilePaneEntry, right: FilePaneEntry, sort: FileSortState, t: ReturnType<typeof useI18n>["t"]): number {
  let result: number
  if (sort.column === "name") {
    result = fileEntryCollator.compare(left.name, right.name)
  } else if (sort.column === "kind") {
    result = fileEntryCollator.compare(getFileEntryKindLabel(left, t), getFileEntryKindLabel(right, t))
  } else {
    const leftValue = sort.column === "size" ? left.size : parseModifiedAt(left.modifiedAt)
    const rightValue = sort.column === "size" ? right.size : parseModifiedAt(right.modifiedAt)
    if (leftValue === undefined) return rightValue === undefined ? 0 : 1
    if (rightValue === undefined) return -1
    result = leftValue - rightValue
  }
  return sort.direction === "ascending" ? result : -result
}

function parseModifiedAt(value: string | undefined): number | undefined {
  if (!value) return undefined
  const timestamp = Date.parse(value)
  return Number.isNaN(timestamp) ? undefined : timestamp
}

function getFileEntryKindLabel(entry: FilePaneEntry, t: ReturnType<typeof useI18n>["t"]): string {
  if (entry.kind === "folder") return t("session.sftp.kind.folder")
  if (entry.kind === "file") return fileKindLabel(entry.name, t("session.sftp.kind.file"))
  if (entry.kind === "symlink") return t("session.sftp.kind.symlink")
  if (entry.kind === "host") return t("session.sftp.kind.host")
  return t("session.sftp.kind.other")
}

function formatModifiedAt(value: string | undefined, todayLabel: string, yesterdayLabel: string): string {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "-"
  const now = new Date()
  const dateKey = (candidate: Date): string => `${candidate.getFullYear()}-${candidate.getMonth()}-${candidate.getDate()}`
  const dayOffset = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000)
  const relativeDay = dateKey(date) === dateKey(now)
    ? todayLabel
    : dayOffset === 1
      ? yesterdayLabel
      : date.toLocaleDateString("en-GB", { weekday: "short" })
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
  return `${relativeDay}${todayLabel === "Today" ? ", " : " "}${time}`
}

function formatFileSize(size: number | undefined): string {
  if (size === undefined) return "-"
  if (size < 1_024) return `${size} B`
  if (size < 1_024 * 1_024) return `${(size / 1_024).toFixed(1)} KB`
  if (size < 1_024 * 1_024 * 1_024) return `${(size / (1_024 * 1_024)).toFixed(1)} MB`
  return `${(size / (1_024 * 1_024 * 1_024)).toFixed(1)} GB`
}

function fileKindLabel(name: string, fallback: string): string {
  const normalized = name.toLowerCase()
  if (normalized.startsWith(".")) return "Document"
  if (/\.(zip|tar|gz|tgz|7z|rar)$/.test(normalized) || normalized.endsWith(".tar.gz")) return "Archive"
  if (/\.(md|markdown)$/.test(normalized)) return "Markdown"
  if (/\.(ya?ml)$/.test(normalized)) return "YAML"
  if (/\.json$/.test(normalized)) return "JSON"
  if (/\.html?$/.test(normalized)) return "HTML"
  if (/\.(m?js|cjs)$/.test(normalized)) return "JavaScript"
  if (/\.css$/.test(normalized)) return "CSS"
  if (/\.(png|jpe?g|gif|svg|webp|bmp)$/.test(normalized)) return "Image"
  if (/\.log$/.test(normalized)) return "Log"
  if (/\.(conf|ini|toml)$/.test(normalized)) return "Configuration"
  if (/\.txt$/.test(normalized)) return "Text"
  return fallback
}
