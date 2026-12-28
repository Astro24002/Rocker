import { useEffect, useRef, useState } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { SftpDirectoryEntry } from "../terminal/session-state"

interface LocalDirectory {
  path: string
  entries: SftpDirectoryEntry[]
  loading: boolean
  error?: string
}

export function useLocalDirectory(bridge: RockerBridge, enabled: boolean) {
  const localRootPath = useRef<string | undefined>(undefined)
  const [requestedPath, setRequestedPath] = useState<string>()
  const [localDirectory, setLocalDirectory] = useState<LocalDirectory>({ path: "", entries: [], loading: true })
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0)
  const [filter, setFilter] = useState("")
  const [showHidden, setShowHidden] = useState(false)

  useEffect(() => {
    if (!enabled) {
      localRootPath.current = undefined
      setRequestedPath(undefined)
      setFilter("")
      setShowHidden(false)
      setLocalDirectory(current => current.path || current.error ? { path: "", entries: [], loading: true } : current)
      return
    }
    let active = true
    setLocalDirectory(current => ({ ...current, loading: true, error: undefined }))
    void bridge.sftp.listLocal(requestedPath ?? localRootPath.current).then(directory => {
      if (!active) return
      localRootPath.current ??= directory.path
      setLocalDirectory({ path: directory.path, entries: directory.entries, loading: false })
    }).catch((reason: unknown) => {
      if (!active) return
      setLocalDirectory(current => ({ ...current, loading: false, error: reason instanceof Error ? reason.message : String(reason) }))
    })
    return () => { active = false }
  }, [bridge, enabled, requestedPath, localRefreshNonce])

  const navigateLocal = (path: string): void => {
    if (path === localDirectory.path) return
    setRequestedPath(path)
    setLocalDirectory({ path, entries: [], loading: true })
  }

  return { localRootPath, localDirectory, navigateLocal, setLocalRefreshNonce, filter, setFilter, showHidden, setShowHidden }
}
