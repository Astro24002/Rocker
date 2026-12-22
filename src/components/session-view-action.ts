import { FolderClosed, Terminal } from "lucide-react"
import { isSshSession, type WorkspaceSession } from "../features/terminal/session-state"

export function sessionViewAction(session: WorkspaceSession | undefined, showingFiles: boolean) {
  if (!isSshSession(session)) return undefined
  if (session.files && showingFiles) {
    return { id: "session.show-terminal", label: "commands.showTerminal", icon: Terminal, fill: "none" } as const
  }
  return {
    id: "session.sftp",
    label: session.files ? "commands.showSftp" : "hosts.action.openSftp",
    icon: FolderClosed,
    fill: session.files ? "currentColor" : "none"
  } as const
}
