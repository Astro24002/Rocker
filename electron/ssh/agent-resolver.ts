import { connect } from "node:net"
import type { HostSshOptions } from "../storage/types"

const windowsAgent = "\\\\.\\pipe\\openssh-ssh-agent"

function reachable(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(path)
    const finish = (available: boolean) => {
      socket.destroy()
      resolve(available)
    }
    socket.once("error", () => finish(false))
    socket.once("connect", () => finish(true))
    socket.setTimeout(750, () => finish(false))
  })
}

export async function resolveAgent(
  mode: HostSshOptions["agent"] = "auto",
  path = process.env.SSH_AUTH_SOCK,
  platform: NodeJS.Platform = process.platform,
  available = reachable
): Promise<string | undefined> {
  if (mode === "pageant") return platform === "win32" ? "pageant" : undefined
  if (platform !== "win32") return path || undefined
  if (mode === "openssh" || await available(windowsAgent)) return windowsAgent
  return path || "pageant"
}
