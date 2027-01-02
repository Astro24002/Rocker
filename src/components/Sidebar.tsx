import { Copy, ExternalLink, FolderClosed, FolderMinus, History, Network, Pencil, Server, Settings, X } from "lucide-react"
import { sessionViewAction } from "./session-view-action"
import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactElement } from "react"
import { createPortal } from "react-dom"
import { useI18n } from "../i18n"
import { isCommandEnabled, type CommandContext, type CommandId } from "../features/commands/command-registry"
import { NavItem } from "./NavItem"
import { IconButton } from "./IconButton"
import { isCompactSidebar, normalizeSidebarWidth } from "../shared/sidebar-width"
import rockerMark from "../../build/icon.svg"
import ubuntu from '../assets/platforms/ubuntu.svg'
import debian from '../assets/platforms/debian.svg'
import { filesFor, isSftpSession, isSshSession, sessionKind, type SessionKind, type TransferBadge, type WorkspaceSession } from "../features/terminal/session-state"
import { sessionRoute, type NavKey, type WorkspaceNavKey } from "../app/navigation/workspace-navigation"

export type SessionCommandId = Extract<CommandId, `session.${string}`>
export type ContextMenuOwner = "sidebar" | "terminal"

interface SidebarProps {
  width: number
  activeNav: WorkspaceNavKey
  sftpTheme?: string
  sessions?: WorkspaceSession[]
  activeSessionId?: string
  forwardingCount?: number
  themeForHost?(hostId: string): string
  commandPaletteOpen?: boolean
  contextMenuOwner?: ContextMenuOwner
  onNavigate(nav: NavKey | "settings"): void
  onSessionActivate?(id: string, pointerTrigger?: HTMLButtonElement): void
  onSessionCommand?(commandId: SessionCommandId, session: WorkspaceSession): void
  onContextMenuOwnerChange?(owner: ContextMenuOwner | undefined): void
  onRestoreFocus?(sessionId: string): void
  commandContext?: CommandContext
}

const navItems: Array<{ key: NavKey; icon: typeof Server }> = [
  { key: "hosts", icon: Server },
  { key: "sftp", icon: FolderClosed },
  { key: "port-forwarding", icon: Network },
  { key: "history", icon: History }
]

export const clampSidebarWidth = normalizeSidebarWidth

export function Sidebar({ width, activeNav, sftpTheme, sessions: entries = [], forwardingCount, activeSessionId, themeForHost, commandPaletteOpen = false, contextMenuOwner, onNavigate, onSessionActivate, onSessionCommand, onContextMenuOwnerChange, onRestoreFocus, commandContext }: SidebarProps) {
  const sessions = entries.filter(entry => isSshSession(entry) || (isSftpSession(entry) && entry.detached))
  const transferCount = entries.reduce((count, entry) =>
    isSftpSession(entry) && !entry.detached ? count + (entry.activeTransferCount ?? 0) : count, 0)
  const { t } = useI18n()
  const [menuSessionId, setMenuSessionId] = useState<string>()
  const [menuPosition, setMenuPosition] = useState<{ left: number; top: number }>()
  const sidebarRef = useRef<HTMLElement>(null)
  const sessionListRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const pendingRestoreSessionId = useRef<string | undefined>(undefined)
  const previousActiveNav = useRef<SidebarProps["activeNav"]>(activeNav)

  const positionSessionMenu = useCallback((): void => {
    const trigger = menuTriggerRef.current
    const menu = menuRef.current
    if (!trigger || !menu) return
    const anchor = trigger.getBoundingClientRect()
    const left = Math.max(8, Math.min(anchor.right + 8, window.innerWidth - menu.offsetWidth - 8))
    const top = Math.max(8, Math.min(anchor.top + 4, window.innerHeight - menu.offsetHeight - 8))
    setMenuPosition((current) => current?.left === left && current.top === top ? current : { left, top })
  }, [])

  useLayoutEffect(() => {
    if (!menuSessionId) return
    positionSessionMenu()
    const list = sessionListRef.current
    list?.addEventListener("scroll", positionSessionMenu)
    window.addEventListener("resize", positionSessionMenu)
    return () => {
      list?.removeEventListener("scroll", positionSessionMenu)
      window.removeEventListener("resize", positionSessionMenu)
    }
  }, [menuSessionId, positionSessionMenu, width])

  const closeSessionMenu = useCallback((restoreFocus = true): void => {
    if (!menuSessionId) return
    if (restoreFocus) pendingRestoreSessionId.current = menuSessionId
    else pendingRestoreSessionId.current = undefined
    setMenuSessionId(undefined)
    if (contextMenuOwner !== "terminal") onContextMenuOwnerChange?.(undefined)
  }, [contextMenuOwner, menuSessionId, onContextMenuOwnerChange])

  const menuPositioned = menuPosition !== undefined
  useLayoutEffect(() => {
    if (menuSessionId && menuPositioned && contextMenuOwner !== "terminal") menuRef.current?.focus()
  }, [menuSessionId, menuPositioned, contextMenuOwner])

  useEffect(() => {
    if (!menuSessionId) return
    if (contextMenuOwner === "terminal") {
      pendingRestoreSessionId.current = undefined
      setMenuSessionId(undefined)
      return
    }
    const close = (): void => closeSessionMenu()
    window.addEventListener("click", close)
    return () => window.removeEventListener("click", close)
  }, [closeSessionMenu, contextMenuOwner, menuSessionId])

  useEffect(() => {
    if (!commandPaletteOpen) return
    pendingRestoreSessionId.current = undefined
    setMenuSessionId(undefined)
    if (contextMenuOwner === "sidebar") onContextMenuOwnerChange?.(undefined)
  }, [commandPaletteOpen, contextMenuOwner, onContextMenuOwnerChange])

  useEffect(() => {
    const navigationChanged = previousActiveNav.current !== activeNav
    previousActiveNav.current = activeNav
    if (!navigationChanged || !menuSessionId) return
    closeSessionMenu()
  }, [activeNav, closeSessionMenu, menuSessionId])

  useEffect(() => {
    const sessionId = pendingRestoreSessionId.current
    if (menuSessionId || !sessionId) return
    pendingRestoreSessionId.current = undefined
    if (menuTriggerRef.current?.isConnected) {
      menuTriggerRef.current.focus()
      return
    }
    onRestoreFocus?.(sessionId)
  }, [menuSessionId, onRestoreFocus])

  const openSessionMenu = useCallback((sessionId: string, trigger: HTMLButtonElement): void => {
    if (commandPaletteOpen) return
    pendingRestoreSessionId.current = undefined
    menuTriggerRef.current = trigger
    if (menuSessionId !== sessionId) setMenuPosition(undefined)
    onContextMenuOwnerChange?.("sidebar")
    setMenuSessionId(sessionId)
  }, [commandPaletteOpen, menuSessionId, onContextMenuOwnerChange])

  const menuSession = sessions.find(session => session.id === menuSessionId)
  const viewAction = sessionViewAction(menuSession, activeNav === "session-sftp" && menuSessionId === activeSessionId)

  return (
    <aside className="sidebar" data-compact={isCompactSidebar(width)} ref={sidebarRef} style={{ width: normalizeSidebarWidth(width) }}>
      <div className="sidebar-brand">
        {!isCompactSidebar(width) && <>
          <img alt="" aria-hidden="true" src={rockerMark} />
          <span>Rocker</span>
        </>}
        <IconButton className="brand-settings" label={t("nav.settings")} onClick={() => onNavigate("settings")}>
          <Settings size={16} aria-hidden="true" />
        </IconButton>
      </div>

      <nav className="primary-nav" aria-label={t("sidebar.primaryNavigation")}>
        {navItems.map(({ key, icon }) => (
          <NavItem
            key={key}
            icon={icon}
            label={t(`nav.${key === "port-forwarding" ? "portForwarding" : key}`)}
            theme={key === "sftp" ? sftpTheme : undefined}
            active={activeNav === key || (key === "sftp" && activeNav === "host-sftp") || (key === "port-forwarding" && activeNav === "host-port-forwarding")}
            count={key === "sftp" ? transferCount : key === "port-forwarding" ? forwardingCount : undefined}
            description={key === "sftp" && transferCount ? `${t("session.sftp.transfers")}: ${transferCount}`
              : key === "port-forwarding" && forwardingCount ? `${forwardingCount} ${t("ports.status.forwarding")}` : undefined}
            onClick={() => onNavigate(key)}
          />
        ))}
      </nav>

      <section className="session-section" aria-label={t("sidebar.workspaceSessions")}>
        {sessions.length === 0 ? null : (
          <div className="sidebar-session-list" ref={sessionListRef}>
            {sessions.map((session) => (
              <div key={session.id} className="sidebar-session-row">
                <button aria-current={isSessionDestinationActive(session, activeNav) && session.id === activeSessionId ? "page" : undefined} aria-description={sessionActivityDescription(session, t)} aria-expanded={menuSessionId === session.id} aria-haspopup="menu" aria-label={`${kindBadge(sessionKind(session))} ${session.label}`} className="session-activate-button" data-active={session.id === activeSessionId} data-session-id={session.id} data-session-kind={sessionKind(session)} data-theme={isSessionDestinationActive(session, activeNav) && session.id === activeSessionId ? themeForHost?.(session.hostId) : undefined} ref={(element) => { if (element && menuSessionId === session.id) menuTriggerRef.current = element }} type="button" onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); openSessionMenu(session.id, event.currentTarget) }} onKeyDown={(event) => {
                  const opensMenu = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)
                  if (!opensMenu) return
                  event.preventDefault()
                  event.stopPropagation()
                  openSessionMenu(session.id, event.currentTarget)
                }} onClick={(event) => {
                  if (event.detail > 0 && event.button === 0) onSessionActivate?.(session.id, event.currentTarget)
                  else onSessionActivate?.(session.id)
                }}>
                  <SessionKindIcon session={session} />
                  <SessionName label={session.label} />
                </button>
                {!isCompactSidebar(width) && <button
                  aria-label={`${t("sidebar.close")} ${session.label}`}
                  className="session-close-button"
                  disabled={!isSessionCommandEnabled("session.close", session, commandContext)}
                  title={t("sidebar.close")}
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation()
                    dispatchSessionCommand("session.close", session, commandContext, onSessionCommand, closeSessionMenu)
                  }}
                >
                  <X aria-hidden="true" size={14} strokeWidth={1.8} />
                </button>}
                {menuSessionId === session.id && createPortal(<div aria-label={t("sidebar.sessionActions").replace("{label}", session.label)} className="session-menu" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key !== "Escape") return; event.preventDefault(); closeSessionMenu() }} ref={menuRef} role="menu" style={{ left: menuPosition?.left, top: menuPosition?.top, visibility: menuPosition ? "visible" : "hidden" }} tabIndex={-1}>
                  {sessionKind(session) === "ssh" ? <SessionMenuItem commandId="session.duplicate" disabled={!isSessionCommandEnabled("session.duplicate", session, commandContext)} onClick={() => dispatchSessionCommand("session.duplicate", session, commandContext, onSessionCommand, closeSessionMenu)}><Copy aria-hidden="true" size={14} /><span>{t("sidebar.duplicate")}</span></SessionMenuItem> : null}
                  <SessionMenuItem commandId="session.duplicate-window" disabled={!isSessionCommandEnabled("session.duplicate-window", session, commandContext)} onClick={() => dispatchSessionCommand("session.duplicate-window", session, commandContext, onSessionCommand, closeSessionMenu)}><ExternalLink aria-hidden="true" size={14} /><span>{t("sidebar.duplicateWindow")}</span></SessionMenuItem>
                  <SessionMenuItem commandId="session.rename" disabled={!isSessionCommandEnabled("session.rename", session, commandContext)} onClick={() => dispatchSessionCommand("session.rename", session, commandContext, onSessionCommand, closeSessionMenu)}><Pencil aria-hidden="true" size={14} /><span>{t("sidebar.rename")}</span></SessionMenuItem>
                  {viewAction && <SessionMenuItem commandId={viewAction.id} disabled={!isSessionCommandEnabled(viewAction.id, session, commandContext)}
                    onClick={() => dispatchSessionCommand(viewAction.id, session, commandContext, onSessionCommand, closeSessionMenu)}>
                    <viewAction.icon aria-hidden="true" size={14} /><span>{t(viewAction.label)}</span>
                  </SessionMenuItem>}
                  {isSshSession(session) && session.files && <SessionMenuItem commandId="session.close-sftp" disabled={!isSessionCommandEnabled("session.close-sftp", session, commandContext)}
                    onClick={() => dispatchSessionCommand("session.close-sftp", session, commandContext, onSessionCommand, closeSessionMenu)}>
                    <FolderMinus aria-hidden="true" size={14} /><span>{t("commands.closeSftp")}</span>
                  </SessionMenuItem>}
                  {sessionKind(session) === "ssh" ? <SessionMenuItem commandId="session.port-forwarding" disabled={!isSessionCommandEnabled("session.port-forwarding", session, commandContext)} onClick={() => dispatchSessionCommand("session.port-forwarding", session, commandContext, onSessionCommand, closeSessionMenu)}><Network aria-hidden="true" size={14} /><span>{t("commands.portForwarding")}</span></SessionMenuItem> : null}
                  <SessionMenuItem className="session-menu-danger" commandId="session.close" disabled={!isSessionCommandEnabled("session.close", session, commandContext)} onClick={() => dispatchSessionCommand("session.close", session, commandContext, onSessionCommand, closeSessionMenu)}><X aria-hidden="true" size={14} /><span>{t("sidebar.close")}</span></SessionMenuItem>
                </div>, sidebarRef.current?.parentElement ?? document.body)}
              </div>
            ))}
          </div>
        )}
      </section>
    </aside>
  )
}

interface SessionMenuItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  commandId: SessionCommandId
}

const SessionMenuItem = forwardRef<HTMLButtonElement, SessionMenuItemProps>(function SessionMenuItem({ commandId, children, ...props }, ref): ReactElement {
  return <button {...props} ref={ref} aria-disabled={props.disabled ? "true" : undefined} data-command-id={commandId} role="menuitem" type="button">{children}</button>
})

function dispatchSessionCommand(commandId: SessionCommandId, session: WorkspaceSession, commandContext: CommandContext | undefined, onSessionCommand: SidebarProps["onSessionCommand"], closeSessionMenu: () => void): void {
  if (!isSessionCommandEnabled(commandId, session, commandContext)) return
  onSessionCommand?.(commandId, session)
  closeSessionMenu()
}

function kindBadge(kind: SessionKind): string {
  if (kind === "sftp") return "SFTP"
  if (kind === "pf") return "PF"
  return "SSH"
}

function isSessionDestinationActive(session: WorkspaceSession, activeNav: SidebarProps["activeNav"]): boolean {
  return activeNav === sessionRoute(session) || (activeNav === "session-sftp" && isSshSession(session) && !!session.files)
}

function SessionName({ label }: { label: string }) {
  const suffix = label.match(/ ?\(\d+\)$/)?.[0]
  return <span className="session-name" title={label}><span>{suffix ? label.slice(0, -suffix.length) : label}</span>{suffix}</span>
}

function SessionKindIcon({ session }: { session: WorkspaceSession }): ReactElement {
  const kind = sessionKind(session)
  const label = kindBadge(kind)
  const unread = isSshSession(session) && session.hasUnreadActivity
  const badge = filesFor(session)?.transferBadge
  const Icon = isSftpSession(session) ? FolderClosed : Server
  const platform = isSshSession(session) && session.detectedPlatform
  const icon = platform === 'ubuntu' ? ubuntu : platform === 'debian' ? debian : undefined
  return <span aria-hidden="true" className="session-type-icon" data-activity={unread || badge ? "true" : undefined} title={label}>
    {icon ? <img width={14} height={14} src={icon} alt="" /> : <Icon size={14} />}
    {badge && <TransferRing badge={badge} />}
    {unread && <span className="session-activity-dot" />}
  </span>
}

function TransferRing({ badge: { kind, percent } }: { badge: TransferBadge }) {
  const paths = {
    upload: "M6 8.5V3.5M4 5.5l2-2 2 2", download: "M6 3.5v5M4 6.5l2 2 2-2",
    completed: "M3.5 6l1.7 1.8L8.6 4.3", failed: "M6 3.4v3M6 8.5v.1"
  }
  const progress = kind === "completed" || kind === "failed" ? 100 : percent ?? 65
  return <svg className="session-transfer-ring" data-state={kind} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6" cy="6" r="5" opacity=".25" />
    <circle cx="6" cy="6" r="5" pathLength="100" strokeDasharray={`${progress} 100`} transform="rotate(-90 6 6)" />
    <path d={paths[kind]} />
  </svg>
}

function sessionActivityDescription(session: WorkspaceSession, t: ReturnType<typeof useI18n>["t"]): string | undefined {
  const descriptions: string[] = []
  if (isSshSession(session) && session.hasUnreadActivity) descriptions.push(t("sidebar.newActivity"))
  const badge = filesFor(session)?.transferBadge
  if (badge) {
    const label = badge.kind === "completed" || badge.kind === "failed"
      ? t(`session.sftp.transferStatus.${badge.kind}`) : t(`sidebar.${badge.kind}`)
    descriptions.push(`SFTP: ${label}${badge.percent === undefined ? "" : ` ${badge.percent}%`}`)
  }
  return descriptions.join(", ") || undefined
}

function isSessionCommandEnabled(commandId: SessionCommandId, session: WorkspaceSession, commandContext: CommandContext | undefined): boolean {
  return isCommandEnabled(commandId, createSessionCommandContext(commandContext, session))
}

function createSessionCommandContext(commandContext: CommandContext | undefined, session: WorkspaceSession): CommandContext {
  if (commandContext) return { ...commandContext, activeSession: session, connectionState: session.state }
  return {
    activeSession: session,
    connectionState: session.state,
    terminalBufferAvailable: false,
    activeNavigation: "terminal",
    settingsAvailable: true,
    recentSessions: [],
    actions: {
      terminal: {
        search: () => undefined,
        copy: () => undefined,
        paste: () => undefined,
        selectAll: () => undefined,
        clear: () => undefined,
        focus: () => undefined,
        increaseFont: () => undefined,
        decreaseFont: () => undefined,
        resetFont: () => undefined
      },
      session: {
        activate: () => undefined,
        reconnect: () => undefined,
        rename: () => undefined,
        duplicate: () => undefined,
        duplicateWindow: () => undefined,
        splitHorizontal: () => undefined,
        close: () => undefined,
        sftp: () => undefined,
        portForwarding: () => undefined
      },
      navigation: { navigate: () => undefined }
    }
  }
}
