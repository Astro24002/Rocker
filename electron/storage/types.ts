import type { ThemeId } from '../../src/shared/themes'
export type { ThemeId }

export type AuthMethod = "password" | "privateKey" | "agent"

export type HostPlatform = "ubuntu" | "debian" | "linux"

export type HostCharset = "utf-8" | "gb18030" | "iso-8859-1"

export type HostThemeColor = "rocker" | "amber" | "ocean" | "slate"

export type HostSort = "name-asc" | "name-desc" | "recent" | "favorites"

export type HostEnvironment = "production" | "staging" | "development" | "personal"

export type CredentialKind = "password" | "passphrase"

export interface HostSshOptions {
  version: 1
  jumpHostIds?: string[]
  agent?: "auto" | "openssh" | "pageant"
  interactive?: "after-primary" | "only"
}

export interface HostProfile {
  ssh?: HostSshOptions
  id: string
  name: string
  host: string
  port: number
  username: string
  authMethod: AuthMethod
  platform?: HostPlatform
  identityFile?: string
  keyId?: string
  initialDirectory?: string
  group?: string
  publicKeyEnabled?: boolean
  charset?: HostCharset
  themeColor?: HostThemeColor
  environment?: HostEnvironment
  tags?: string[]
  favorite: boolean
  notes: string
}

export interface StoredIdentity {
  id: string
  label: string
  type: string
  path: string
}

export interface StoredHostDocument {
  identities?: StoredIdentity[]
  hosts: HostProfile[]
}

export interface ConnectionHistoryItem {
  attemptName?: string
  id: string
  hostId: string
  kind?: "connection" | "ssh" | "sftp" | "pf"
  parentId?: string
  connectedAt: string
  durationMs: number
  outcome: "connected" | "failed" | "disconnected"
  timingVersion?: 1
  endedAt?: string
  endReason?: "closed" | "remote-exit" | "connection-error" | "cancelled" | "interrupted"
}

export type StoredTerminalLayout =
  | { kind: "leaf"; sessionId: string }
  | {
      kind: "split"
      direction: "horizontal"
      ratio: number
      first: StoredTerminalLayout
      second: StoredTerminalLayout
    }

export interface StoredWorkspaceSession {
  sessionId: string
  hostId: string
  label: string
  /** Omitted by legacy records; it always means SSH. */
  kind?: "ssh" | "sftp" | "pf"
  cols?: number
  rows?: number
  path?: string
  profileId?: string
  applicationProtocol?: "http" | "https"
}

export interface StoredWorkspaceWindow {
  workspaceId: string
  bounds?: { x: number; y: number; width: number; height: number }
  maximized: boolean
  activeSessionId?: string
  sessions: StoredWorkspaceSession[]
  layout?: StoredTerminalLayout
}

export interface StoredWorkspaceDocument {
  version: 1
  windows: StoredWorkspaceWindow[]
}

export type ForwardingLocalAddress = "127.0.0.1" | "::1" | "0.0.0.0"

export interface ForwardingProfile {
  id: string
  hostId: string
  name: string
  description?: string
  localAddress: ForwardingLocalAddress
  localPort: number
  remoteAddress: string
  remotePort: number
  /** Retained for old documents; loading this value never starts a listener. */
  autoStart: boolean
  lastForwardedAt?: string
  createdAt: string
  updatedAt: string
}

export interface StoredForwardingDocument {
  version: 1
  profiles: ForwardingProfile[]
}

export interface AppSettings extends Partial<import('../../src/shared/terminal-settings').TerminalSettings> {
  locale: "en" | "zh-CN"
  sidebarWidth: number
  sidebarFontSize?: 12 | 14
  globalThemeId?: ThemeId
  hostThemeOverrides?: Record<string, ThemeId | undefined>
  hostSort?: HostSort
  hostFavoritesOnly?: boolean
  connectionsTab?: "history" | "trust"
  terminalFont: string
  terminalFontSize: number
  scrollback: 1000 | 5000 | 10000 | 25000 | 50000
  cursorStyle: "block" | "underline" | "bar"
  cursorBlink: boolean
  terminalBell: boolean
  connectionTimeout: number
  autoReconnect: boolean
  reconnectMode: "limited" | "continuous"
  restorePreviousWorkspace: boolean
  confirmMultilinePaste: boolean
  bindAddress: "127.0.0.1" | "::1" | "0.0.0.0"
}
