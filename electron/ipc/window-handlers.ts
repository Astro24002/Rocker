import { BrowserWindow } from "electron"
import { ipcChannels } from "./bridge-contract"
import type { IpcDependencies, RegisterRequest } from "./dependencies"

export function registerWindowHandlers(dependencies: IpcDependencies, handle: RegisterRequest): void {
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
