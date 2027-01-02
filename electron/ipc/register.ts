import { ipcMain } from "electron"
import { ipcChannels } from "./bridge-contract"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { registerHostsHandlers } from "./hosts-handlers"
import { registerSessionsHandlers } from "./sessions-handlers"
import { registerSftpHandlers } from "./sftp-handlers"
import { registerForwardingHandlers } from "./forwarding-handlers"
import { registerBootstrapHandlers } from "./bootstrap-handlers"
import { registerSettingsHandlers } from "./settings-handlers"
import { registerDiagnosticsHandlers } from "./diagnostics-handlers"
import { registerConfigurationHandlers } from "./configuration-handlers"
import { registerWindowHandlers } from "./window-handlers"

export type { IpcDependencies } from "./dependencies"

export function registerIpcHandlers(dependencies: IpcDependencies): () => void {
  const installed: string[] = []
  const cleanups: Array<() => void> = []
  const handle: RegisterRequest = (channel, listener) => {
    ipcMain.handle(channel, listener)
    installed.push(channel)
  }
  const dispose = (): void => {
    for (const channel of installed.splice(0)) ipcMain.removeHandler(channel)
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  }

  try {
    registerHostsHandlers(dependencies, handle)
    cleanups.push(registerSessionsHandlers(dependencies, handle))
    cleanups.push(registerSftpHandlers(dependencies, handle))
    registerForwardingHandlers(dependencies, handle)
    registerBootstrapHandlers(dependencies, handle)
    registerSettingsHandlers(dependencies, handle)
    registerDiagnosticsHandlers(dependencies, handle)
    cleanups.push(registerConfigurationHandlers(dependencies, handle))
    registerWindowHandlers(dependencies, handle)

    cleanups.push(dependencies.sessions.onEvent(({ owner, event }) => {
      dependencies.windows.sendToOwner(owner, ipcChannels.sessionEvent, event)
    }))
    const unsubscribeForwarding = dependencies.forwarding.onEvent?.(({ owner, ...payload }) => {
      dependencies.windows.sendToOwner(owner, ipcChannels.portsEvent, payload)
    })
    if (unsubscribeForwarding) cleanups.push(unsubscribeForwarding)
    const unsubscribeSftp = dependencies.sftp?.onEvent(({ owner, event }) => {
      dependencies.windows.sendToOwner(owner, ipcChannels.sftpEvent, event)
    })
    if (unsubscribeSftp) cleanups.push(unsubscribeSftp)
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}
