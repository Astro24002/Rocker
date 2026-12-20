import type { ReactNode, Ref } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import { SftpWorkspacePage } from "../../features/sftp/SftpWorkspacePage"
import { filesFor, isSshSession, type TerminalWorkspaceState, type WorkspaceSessionPatch } from "../../features/terminal/session-state"
import type { WorkspaceNavKey } from "../navigation/workspace-navigation"
import type { HostProfile } from "../types"

interface ContentStageProps {
  stageRef: Ref<HTMLDivElement>
  activeNav: WorkspaceNavKey
  workspace: TerminalWorkspaceState
  hosts: HostProfile[]
  bridge: RockerBridge
  themeForHost(hostId: string): string
  onOpenSftp(host: HostProfile): void
  onPatch(sessionId: string, patch: WorkspaceSessionPatch): void
  hostList: ReactNode
  terminal: ReactNode
  children: ReactNode
}

export function ContentStage({ stageRef, activeNav, workspace, hosts, bridge, themeForHost,
  onOpenSftp, onPatch, hostList, terminal, children }: ContentStageProps) {
  return (
    <div className="workspace-stage" data-testid="workspace-stage" ref={stageRef} tabIndex={-1}>
      {workspace.sessions.some(isSshSession) && (
        <div className="terminal-workspace-host" hidden={activeNav !== "terminal"}>{terminal}</div>
      )}
      <div className="workspace-destination" data-destination="hosts" hidden={activeNav !== "hosts"}>{hostList}</div>
      {workspace.sessions.map(entry => {
        const session = filesFor(entry)
        if (!session) return null
        const active = entry.id === workspace.activeSessionId && activeNav === "sftp"
        return (
          <div key={session.id} className="session-content-host" data-session-id={session.id}
            data-theme={themeForHost(session.hostId)} hidden={!active}>
            <SftpWorkspacePage active={active} attached={isSshSession(entry)} hosts={hosts} selectedSession={session} bridge={bridge}
              onOpen={onOpenSftp} onPatch={onPatch} />
          </div>
        )
      })}
      {children}
    </div>
  )
}
