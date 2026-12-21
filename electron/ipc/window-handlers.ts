import { BrowserWindow } from "electron"
import { ipcChannels } from "./bridge-contract"
import type { IpcDependencies, RegisterRequest } from "./dependencies"
import { currentOwnerForWebContents } from "./guards"

export function registerWindowHandlers(dependencies: IpcDependencies, handle: RegisterRequest): void {
  handle(ipcChannels.windowSettings, (event, page: unknown) => {
    if (page !== "settings" && page !== "trust") throw new Error("Invalid settings page")
    const owner = currentOwnerForWebContents(dependencies, event.sender.id)
    const target = dependencies.windows.openSettings(owner, page)
    if (page !== "trust") return
    const showTrust = () => target.webContents.send(ipcChannels.windowShowTrust)
    if (dependencies.windows.currentOwnerForWebContents(target.webContents.id)) showTrust()
    else target.webContents.once("did-finish-load", showTrust)
  })
  handle(ipcChannels.windowMinimize, (event) => BrowserWindow.fromWebContents(event.sender)?.minimize())
  handle(ipcChannels.windowToggleMaximize, (event) => {
    const target = BrowserWindow.fromWebContents(event.sender)
    if (target && dependencies.windowMaximizer) {
      dependencies.windowMaximizer.toggle(target)
      return
    }
    if (target?.isMaximized()) target.unmaximize()
    else target?.maximize()
  })
  handle(ipcChannels.windowIsMaximized, (event) => {
    const target = BrowserWindow.fromWebContents(event.sender)
    return target ? dependencies.windowMaximizer?.isMaximized(target) ?? target.isMaximized() : false
  })
  handle(ipcChannels.windowClose, (event) => BrowserWindow.fromWebContents(event.sender)?.close())
}
