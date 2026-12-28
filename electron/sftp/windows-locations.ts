import { execFile } from "node:child_process"
import { win32 } from "node:path"
import { promisify } from "node:util"
import type { LocalListing, LocalLocation } from "./types"

const folders = ["desktop", "downloads", "documents", "pictures", "music", "videos"] as const
const run = promisify(execFile)

// Static, local-only query. Don't poll network shares or removable media for labels.
const query = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
foreach ($drive in [IO.DriveInfo]::GetDrives()) {
  $label = ''
  try { if ($drive.DriveType -eq 'Fixed' -and $drive.IsReady) { $label = $drive.VolumeLabel } } catch {}
  [Console]::WriteLine($drive.Name + $label)
}`

async function driveLines() {
  const root = process.env.SystemRoot
  if (!root || !/^[A-Za-z]:\\/.test(root)) throw new Error("System root unavailable")
  const system = win32.join(root, "System32")
  const options = { windowsHide: true, timeout: 5000, maxBuffer: 32768 }
  try {
    const executable = win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe")
    const result = await run(executable, ["-NoProfile", "-NonInteractive", "-Command", query], options)
    if (/^[A-Za-z]:\\/m.test(result.stdout)) return result.stdout.split(/\r?\n/)
  } catch { /* Managed devices may disable PowerShell. Fall back to drive letters. */ }
  const result = await run(win32.join(system, "fsutil.exe"), ["fsinfo", "drives"], options)
  return result.stdout.match(/[A-Za-z]:\\/g) ?? []
}

export async function windowsLocations(getPath: (key: typeof folders[number]) => string, drives = driveLines): Promise<LocalListing> {
  const locations: LocalLocation[] = []
  for (const kind of folders) {
    try {
      const path = getPath(kind)
      if (win32.isAbsolute(path)) locations.push({ kind, path })
    } catch { /* A missing known folder must not hide the other locations. */ }
  }
  const seen = new Set<string>()
  for (const line of await drives().catch(() => [])) {
    if (!/^[A-Za-z]:\\/.test(line)) continue
    const path = line.slice(0, 3).toUpperCase()
    if (seen.has(path)) continue
    seen.add(path)
    locations.push({ kind: "drive", path, label: line.slice(3).trim() || undefined })
  }
  return { path: "", entries: [], locations, drivesUnavailable: !seen.size }
}
