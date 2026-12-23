import type { ipcMain } from "electron"
import type { DiagnosticLogger } from "../diagnostics/diagnostic-logger"
import type { DiagnosticRuntimeMetadata } from "../diagnostics/diagnostic-types"
import type { ForwardingManager } from "../ports/forwarding-manager"
import type { PortService } from "../ports/port-service"
import type { CredentialVault } from "../storage/credentials"
import type { ForwardingProfileStore } from "../storage/forwarding-profile-store"
import type { SerializedOperationQueue } from "../storage/operation-queue"
import type { ConfigBundleService, ExportSnapshot } from "../storage/config-bundle"
import type { HistoryStore } from "../storage/history-store"
import type { HostStore } from "../storage/host-store"
import type { HostMutationJournal } from "../storage/host-mutation-journal"
import type { SettingsStore } from "../storage/settings-store"
import type { StorageHealth } from "../storage/storage-result"
import type { SshConnectionManager } from "../ssh/connection-manager"
import type { HostKeyAuditRecord, StoredHostKeyRecord } from "../ssh/host-keys"
import type { TerminalSessionManager } from "../ssh/terminal-session-manager"
import type { SftpManager } from "../sftp/sftp-manager"
import type { WorkspaceWindowManager } from "../windows/workspace-window-manager"
import type { SessionLaunchRequest } from "./bridge-contract"

export interface IpcDependencies {
  authPrompts?: import("../ssh/auth-prompts").AuthPrompts
  hosts: HostStore
  hostChanges: Pick<HostMutationJournal, "run">
  credentials: CredentialVault
  hostKeys: HostKeyManagementStore
  sessions: TerminalSessionManager
  connections: SshConnectionManager
  ports: PortService
  forwarding: ForwardingManager
  sftp: SftpManager
  forwardingProfiles?: Pick<ForwardingProfileStore, "list" | "get" | "save" | "remove" | "replace" | "flush">
  history: Pick<HistoryStore, "list" | "clear" | "loadWithStatus">
  settings: SettingsStore
  diagnostics: DiagnosticLogger
  mutations: SerializedOperationQueue
  configuration: Pick<ConfigBundleService, "preview" | "import">
  createConfigurationExportSnapshot(includeCredentials: boolean): Promise<ExportSnapshot>
  diagnosticsAppVersion?: string
  diagnosticsBuildChannel?: DiagnosticRuntimeMetadata["buildChannel"]
  diagnosticsRuntimeMode?: DiagnosticRuntimeMetadata["runtimeMode"]
  windows: WorkspaceWindowManager
  windowMaximizer?: Pick<import("../windows/work-area-maximizer").WorkAreaMaximizer, "toggle" | "isMaximized">
  createDuplicateWindow?(request: SessionLaunchRequest): Promise<void>
}

interface BootstrapHealthStore {
  health(options?: { consumeHealth?: boolean }): Promise<StorageHealth>
}

interface HostKeyManagementStore extends BootstrapHealthStore {
  entries(): Promise<StoredHostKeyRecord[]>
  auditEntries(): Promise<HostKeyAuditRecord[]>
  remove(host: string, port: number, expectedFingerprint: string): Promise<void>
}

export type RegisterRequest = typeof ipcMain.handle
