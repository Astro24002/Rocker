import type { ReactNode, Ref } from "react"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import { SftpWorkspacePage } from "../../features/sftp/SftpWorkspacePage"
import { useLocalDirectory } from "../../features/sftp/use-local-directory"
import { filesFor, isSftpSession, isSshSession, type SftpWorkspaceSession, type TerminalWorkspaceState, type WorkspaceSessionPatch } from "../../features/terminal/session-state"
import type { PaneSide, SftpPanes, WorkspaceNavKey } from "../navigation/workspace-navigation"
import type { HostProfile } from "../types"

interface ContentStageProps {
  stageRef: Ref<HTMLDivElement>
  activeNav: WorkspaceNavKey
  workspace: TerminalWorkspaceState
  hosts: HostProfile[]
  bridge: RockerBridge
  themeForHost(hostId: string): string
  panes: SftpPanes
  onFocusPane(session: SftpWorkspaceSession): void
  onChooseSource?(side: PaneSide, source: HostProfile | "local" | "hosts"): void
  sftpActions(session: SftpWorkspaceSession): ReactNode
  onPatch(sessionId: string, patch: WorkspaceSessionPatch): void
  hostList: ReactNode
  terminal: ReactNode
  children: ReactNode
}

export function ContentStage({ stageRef, activeNav, workspace, hosts, bridge, themeForHost,
  panes, onChooseSource, onFocusPane, sftpActions, onPatch, hostList, terminal, children }: ContentStageProps) {
  const browsing = activeNav === "sftp" || activeNav === "host-sftp"
  const split = browsing && panes.left !== "local" && panes.right !== "local"
  const local = useLocalDirectory(bridge, panes.left === "local" || panes.right === "local")
  const sides = ["left", "right"] as const
  const pages: ReactNode[] = []
  const sourceProps = (side: PaneSide) => {
    const peer = panes[side === "left" ? "right" : "left"]
    const peerHost = typeof peer === "object" ? workspace.sessions.find(entry => entry.id === peer.id)?.hostId : undefined
    const blocked = peerHost ? `host:${peerHost}` : peer === "local" ? "local" : undefined
    return { side, single: split, onChooseSource, blocked }
  }
  if (browsing) for (const side of sides) {
    if (panes[side] !== "hosts") continue
    pages.push(<div key={`picker-${side}`} className="workspace-destination" data-destination="sftp">
      <SftpWorkspacePage {...sourceProps(side)} hosts={onChooseSource ? hosts : []} bridge={bridge} sharedLocal={local} onPatch={onPatch} />
    </div>)
  }
  for (const entry of workspace.sessions) {
    const session = filesFor(entry)
    if (!session) continue
    const standalone = isSftpSession(entry) && !entry.detached
    const side = browsing && standalone ? sides.find(key => {
      const source = panes[key]
      return typeof source === "object" && source.id === session.id
    }) : undefined
    const active = standalone ? !!side : entry.id === workspace.activeSessionId && activeNav === "session-sftp"
    const focusPane = split && side && entry.id !== workspace.activeSessionId ? () => onFocusPane(session) : undefined
    const page = <div key={session.id} className="session-content-host" data-session-id={session.id}
      onFocusCapture={focusPane} onPointerDownCapture={focusPane}
      data-theme={themeForHost(session.hostId)} hidden={!active}>
      <SftpWorkspacePage {...(side ? sourceProps(side) : { single: standalone })} active={active} attached={isSshSession(entry)} hosts={hosts}
        selectedSession={session} bridge={bridge} sharedLocal={standalone ? local : undefined}
        actions={side && sftpActions(session)} onPatch={onPatch} />
    </div>
    if (side === "left") pages.unshift(page)
    else pages.push(page)
  }
  return (
    <div className="workspace-stage" data-sftp-split={split} data-testid="workspace-stage" ref={stageRef} tabIndex={-1}>
      {workspace.sessions.some(isSshSession) && (
        <div className="terminal-workspace-host" hidden={activeNav !== "terminal"}>{terminal}</div>
      )}
      <div className="workspace-destination" data-destination="hosts" hidden={activeNav !== "hosts"}>{hostList}</div>
      {pages}
      {children}
    </div>
  )
}
