import type { PortStatus } from "../../app/types"
import type { useI18n } from "../../i18n"

export function normalizeRemoteAddress(address: string): string {
  return address === "0.0.0.0" || address === "::" || address === "*" ? "127.0.0.1" : address
}

export function formatPortError(error: string, t: ReturnType<typeof useI18n>["t"]): string {
  if (error.includes("LOCAL_PORT_IN_USE")) return t("ports.localPortInUse")
  if (error.includes("FORWARDING_LEASE_RELEASE_FAILED")) return t("ports.leaseReleaseFailed")
  return error
}

export function formatAddress(address: string, port: number): string {
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`
}

export function statusKey(status: PortStatus): "ports.status.discovered" | "ports.status.starting" | "ports.status.forwarding" | "ports.status.suspended" | "ports.status.stopping" | "ports.status.stopped" | "ports.status.error" {
  return `ports.status.${status}`
}
