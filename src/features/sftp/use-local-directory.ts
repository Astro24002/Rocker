import { useEffect, useRef, useState } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import type { LocalListing, LocalLocation } from "../../../electron/sftp/types"

interface LocalDirectory extends LocalListing {
  loading: boolean
  error?: string
}

export function useLocalDirectory(bridge: RockerBridge, enabled: boolean) {
  const localRootPath = useRef<string | undefined>(undefined)
  const [requestedPath, setRequestedPath] = useState<string>()
  const [computer, setComputer] = useState(false)
  const [root, setRoot] = useState<LocalLocation>()
  const [localDirectory, setLocalDirectory] = useState<LocalDirectory>({ path: "", entries: [], loading: true })
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0)
  const [filter, setFilter] = useState("")
  const [showHidden, setShowHidden] = useState(false)

  useEffect(() => {
    if (!enabled) {
      localRootPath.current = undefined
      setRequestedPath(undefined)
      setRoot(undefined)
      setComputer(false)
      setFilter("")
      setShowHidden(false)
      setLocalDirectory(current => current.path || current.error || current.locations ? { path: "", entries: [], loading: true } : current)
      return
    }
    let active = true
    setLocalDirectory(current => ({ ...current, loading: true, error: undefined }))
    const listing = computer ? bridge.sftp.listLocal(undefined, "computer") : bridge.sftp.listLocal(requestedPath ?? localRootPath.current)
    void listing.then(directory => {
      if (!active) return
      if (!computer) localRootPath.current ??= directory.path
      setLocalDirectory({ ...directory, loading: false })
    }).catch((reason: unknown) => {
      if (!active) return
      setLocalDirectory(current => ({ ...current, loading: false, error: reason instanceof Error ? reason.message : String(reason) }))
    })
    return () => { active = false }
  }, [bridge, enabled, computer, requestedPath, localRefreshNonce])

  const selectLocation = (location?: LocalLocation): void => {
    localRootPath.current = location?.path
    setRoot(location)
    setComputer(!location)
    setFilter("")
    setRequestedPath(location?.path)
    setLocalDirectory({ path: location?.path ?? "", entries: [], loading: true })
  }

  const navigateLocal = (path: string): void => {
    if (path === localDirectory.path) return
    setRequestedPath(path)
    setLocalDirectory({ path, entries: [], loading: true })
  }

  const openComputer = bridge.app?.platform === "win32" ? () => selectLocation() : undefined
  return { localRootPath, localDirectory, navigateLocal, setLocalRefreshNonce, filter, setFilter, showHidden, setShowHidden,
    computer, openComputer, root, selectLocation }
}
