import { Server } from "lucide-react"
import type { HostProfile } from "../app/types"
import debian from "../assets/platforms/debian.svg"
import ubuntu from "../assets/platforms/ubuntu.svg"

export function HostIcon({ host }: { host?: HostProfile }) {
  const icon = host?.platform === "ubuntu" ? ubuntu : host?.platform === "debian" ? debian : undefined
  return icon ? <img alt="" width={16} height={16} src={icon} /> : <Server aria-hidden size={16} />
}
