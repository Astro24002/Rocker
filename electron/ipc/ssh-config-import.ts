import { readConfigSnapshot } from "../ssh/config-files"
import { connectionRoute } from "../ssh/route-plan"
import { dialog, type BrowserWindow, type MessageBoxOptions } from "electron"
import { ConfigImportError, previewOpenSSHConfig } from "../ssh/config-import"
import { uniqueHostName } from "../storage/host-store"
import type { HostProfile } from "../storage/types"
import type { RuntimeOwner } from "../runtime/owner"
import type { IpcDependencies } from "./dependencies"
import { assertCurrentOwner } from "./guards"


export async function confirmSshImport(
  dependencies: IpcDependencies, owner: RuntimeOwner, target: BrowserWindow | null, path: string
): Promise<HostProfile[]> {
  const zh = (await dependencies.settings.get()).locale === "zh-CN"
  const show = (options: MessageBoxOptions) => {
    assertCurrentOwner(dependencies, owner)
    return target ? dialog.showMessageBox(target, options) : dialog.showMessageBox(options)
  }
  try {
    const { source, digest } = await readConfigSnapshot(path)
    const preview = previewOpenSSHConfig(source)
    const existing = await dependencies.hosts.list()
    let selected: Set<string> | undefined
    let rows = reviewRows(preview.profiles, existing, zh)
    if (!rows.length) {
      await show({ message: zh ? "没有可新增的主机" : "No new hosts found." })
      return []
    }
    const warning = preview.skipsAddKeysToAgent ? (zh ? "不会导入 AddKeysToAgent 设置。\n" : "AddKeysToAgent will not be imported.\n") : ""
    for (let start = 0; start < rows.length;) {
      const last = start + 8 >= rows.length
      const action = last ? (zh ? "全部导入" : "Import all") : (zh ? "下一页" : "Next")
      const result = await show({
        type: "question", message: zh ? "检查新增主机 · " + rows.length : "Review new hosts · " + rows.length,
        detail: warning + rows.slice(start, start + 8).map(row => row.text).join("\n"),
        buttons: [zh ? "取消" : "Cancel", action, ...(!selected && !start && rows.length > 1 ? [zh ? "逐项选择" : "Choose hosts"] : [])],
        defaultId: 0, cancelId: 0
      })
      if (result.response === 2 && !selected) {
        selected = new Set()
        for (const row of rows) {
          const answer = await show({
            type: "question", message: zh ? "导入该主机及其必需的跳板？" : "Include this host and its required jump hosts?",
            detail: row.text, buttons: zh ? ["取消", "选择", "跳过"] : ["Cancel", "Include", "Skip"],
            defaultId: 2, cancelId: 0
          })
          if (answer.response === 0) return []
          if (answer.response === 1) for (const hop of connectionRoute(preview.profiles, row.id)) selected.add(hop.id)
        }
        rows = reviewRows(preview.profiles.filter(host => selected?.has(host.id)), existing, zh)
        if (!rows.length) return []
        continue
      }
      if (result.response !== 1) return []
      start += 8
    }
    return await dependencies.mutations.run(async () => {
      assertCurrentOwner(dependencies, owner)
      if ((await readConfigSnapshot(path)).digest !== digest) throw new Error("SSH config changed")
      assertCurrentOwner(dependencies, owner)
      return dependencies.hosts.importOpenSSHConfig(source, undefined, existing, selected)
    })
  } catch (error) {
    const detail = error instanceof ConfigImportError
      ? (zh ? "请检查或移除不受支持的配置，第 " + error.line + " 行" : "Check unsupported or invalid settings on line " + error.line) + " (" + error.code + ")"
      : (zh ? "请检查文件及主机列表后重新导入。" : "Check the file and host list, then preview again.")
    await show({ type: "error", message: zh ? "无法导入 SSH 配置" : "Could not import SSH config", detail })
    return []
  }
}

function reviewRows(profiles: HostProfile[], existing: HostProfile[], zh: boolean) {
  const names = existing.map(host => host.name)
  const ids = new Map(existing.map(host => [host.id, host]))
  const rows: { id: string; text: string }[] = []
  for (const host of profiles) {
    const prior = ids.get(host.id)
    if (prior) {
      if (prior.host !== host.host || prior.port !== host.port || prior.username !== host.username ||
        prior.identityFile !== host.identityFile || prior.authMethod !== host.authMethod ||
        JSON.stringify(prior.ssh) !== JSON.stringify(host.ssh)) throw new ConfigImportError(1, "target")
      continue
    }
    const name = uniqueHostName(host.name, names)
    ids.set(host.id, { ...host, name })
    names.push(name)
    const method = host.identityFile ? (zh ? "私钥" : "Private key") : "Agent"
    const via = connectionRoute(profiles, host.id).slice(0, -1).map(hop => ids.get(hop.id)?.name).join(" → ")
    const auth = host.ssh?.interactive === "only" ? "Keyboard-interactive" : method + (host.ssh?.interactive ? " + MFA" : "")
    const text = name + "   " + host.username + "@" + host.host + ":" + host.port + "   " + auth + (via ? "   via " + via : "")
    rows.push({ id: host.id, text })
  }
  return rows
}
