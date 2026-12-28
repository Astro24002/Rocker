import { ArrowLeft, ChevronRight, Download, FileText, Film, HardDrive, Image, Monitor, Music } from "lucide-react"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import type { LocalLocation } from "../../../electron/sftp/types"
import { useI18n } from "../../i18n"
import { FileSearch, MatchedName } from "./StandaloneFiles"
import type { useLocalDirectory } from "./use-local-directory"
import "./standalone-path.css"

interface Crumb { id: string; label: string }

interface PathProps {
  title: string
  items: readonly Crumb[]
  onBack?(): void
  onSelect?(item: Crumb): void
  onComputer?(): void
  control?: ReactNode
}

export function StandalonePath({ title, items, onBack, onSelect, onComputer, control }: PathProps) {
  const { t } = useI18n()
  const path = items.at(-1)?.id ?? ""
  const [selected, setSelected] = useState(false)
  const trail = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const current = useRef<HTMLSpanElement>(null)
  const press = useRef<[number, number] | null>(null)
  const hint = `${t("workspace.sftp.selectPath")} · ${path}`
  const select = () => { if (path && path !== ".") setSelected(true) }
  useLayoutEffect(() => {
    if (selected) {
      field.current?.focus()
      field.current?.select()
      return
    }
    const el = trail.current
    if (!el) return
    const end = () => { el.scrollLeft = el.scrollWidth }
    end()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(end)
    observer.observe(el)
    return () => observer.disconnect()
  }, [path, selected])

  return <nav className="sftp-pane-breadcrumb sftp-path" aria-label={`${title}: ${t("workspace.sftp.pathNavigation")}`}>
    <button disabled={!onBack} type="button" onClick={onBack} aria-label={t("workspace.sftp.parentFolder")}><ArrowLeft size={17} aria-hidden="true" /></button>
    {!selected && onComputer && <>
      <button type="button" className="sftp-this-pc" aria-label={t("workspace.sftp.computer")} onClick={onComputer}>
        <Monitor size={16} aria-hidden="true" /><span>{t("workspace.sftp.computer")}</span>
      </button><ChevronRight size={14} aria-hidden="true" />
    </>}
    {selected ? <input ref={field} aria-label={`${title}: ${t("workspace.sftp.fullPath")}`} readOnly value={path}
      onBlur={() => setSelected(false)} onKeyDown={event => {
        if (event.key !== "Escape" && event.key !== "Enter") return
        event.stopPropagation()
        setSelected(false)
        requestAnimationFrame(() => current.current?.focus({ preventScroll: true }))
      }} /> : <div className="sftp-trail" ref={trail} title={hint}
        onPointerDown={event => { press.current = [event.clientX, event.clientY] }}
        onClick={event => {
          const selection = window.getSelection()
          if (event.detail && press.current && Math.hypot(event.clientX - press.current[0], event.clientY - press.current[1]) > 4) {
            // Chromium can collapse a drag that crosses two focusable breadcrumbs.
            if (selection?.isCollapsed) {
              const start = document.caretPositionFromPoint?.(...press.current)
              const end = document.caretPositionFromPoint?.(event.clientX, event.clientY)
              if (start && end && event.currentTarget.contains(start.offsetNode) && event.currentTarget.contains(end.offsetNode)) {
                selection.setBaseAndExtent(start.offsetNode, start.offset, end.offsetNode, end.offset)
              }
            }
            return
          }
          if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return
          const target = (event.target as Element).closest<HTMLElement>("[data-index]")
          const item = items[Number(target?.dataset.index)]
          if (item && item.id !== path) onSelect?.(item)
          else select()
        }}>
        {items.map((item, index) => {
          const last = index === items.length - 1
          return <span key={item.id}>
            {(index > 0 || item.id === `/${item.label}`) && <span className="sftp-separator">{onComputer ? "\\" : "/"}</span>}
            <span role="button" tabIndex={0} ref={last ? current : null} data-index={index} title={last ? hint : item.id}
              aria-current={last ? "location" : undefined} onKeyDown={event => {
                if (event.key !== "Enter" && event.key !== " ") return
                event.preventDefault()
                if (last) select()
                else onSelect?.(item)
              }}>{item.label}</span>
          </span>
        })}
      </div>}
    {control && <div className="sftp-path-control">{control}</div>}
  </nav>
}

const icons = { desktop: Monitor, downloads: Download, documents: FileText, pictures: Image, music: Music, videos: Film, drive: HardDrive }

export function Computer({ browser, title, sourcePicker }: {
  browser: ReturnType<typeof useLocalDirectory>; title: string; sourcePicker: ReactNode
}) {
  const { t } = useI18n()
  const { localDirectory: { locations = [], error, loading, drivesUnavailable }, filter, setFilter, selectLocation } = browser
  const query = filter.trim().toLocaleLowerCase()
  function label(location: LocalLocation) {
    if (location.kind !== "drive") return t(`workspace.sftp.${location.kind}`)
    const letter = location.path.slice(0, 2)
    return location.label ? `${location.label} (${letter})` : letter
  }
  const matches = locations.filter(location => label(location).toLocaleLowerCase().includes(query))
  function group(drives: boolean) {
    const items = matches.filter(item => (item.kind === "drive") === drives)
    if (!items.length) return null
    const heading = t(drives ? "workspace.sftp.drives" : "workspace.sftp.folders")
    return <section className="sftp-location-group" data-drives={drives} aria-label={heading}>
      <h3>{heading}</h3><div>{items.map(item => {
        const Icon = icons[item.kind]
        return <button key={`${item.kind}:${item.path}`} type="button" title={item.path} onClick={() => selectLocation(item)}>
          <Icon size={19} strokeWidth={1.75} aria-hidden="true" /><MatchedName name={label(item)} query={query} />
          {drives && <ChevronRight size={15} aria-hidden="true" />}
        </button>
      })}</div>
    </section>
  }
  return <>
    <header className="sftp-pane-titlebar">
      <div className="source-slot" role="heading" aria-level={2} aria-label={title}>{sourcePicker}</div>
      <div className="sftp-pane-controls"><FileSearch title={title} locations query={filter} change={setFilter} /></div>
    </header>
    <nav className="sftp-pane-breadcrumb sftp-path" aria-label={title}>
      <button disabled type="button" aria-label={t("workspace.sftp.parentFolder")}><ArrowLeft size={17} aria-hidden="true" /></button>
      <strong className="sftp-this-pc" aria-current="location"><Monitor size={16} aria-hidden="true" />{t("workspace.sftp.computer")}</strong>
    </nav>
    <div className="sftp-locations">
      {group(false)}{group(true)}
      {drivesUnavailable && <p role="status">{t("workspace.sftp.drivesUnavailable")}</p>}
      {!matches.length && !drivesUnavailable && <p role="status">{error ?? t(loading ? "session.sftp.loading" : "workspace.sftp.noLocations")}</p>}
    </div>
  </>
}
