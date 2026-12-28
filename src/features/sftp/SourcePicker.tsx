import { Check, ChevronDown, Laptop, Search, Server } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import type { PaneSide } from "../../app/navigation/workspace-navigation"
import type { HostProfile } from "../../app/types"
import { useI18n } from "../../i18n"
import "./source-picker.css"

type Source = HostProfile | "local" | "hosts"

interface SourcePickerProps {
  side: PaneSide
  hosts: readonly HostProfile[]
  value: string
  fallback?: string
  blocked?: string
  onChoose(side: PaneSide, source: Source): void
}

function key(source: Source) {
  return typeof source === "string" ? source : `host:${source.id}`
}

export function SourcePicker({ side, hosts, value, fallback, blocked, onChoose }: SourcePickerProps) {
  const { t } = useI18n()
  const label = t(side === "left" ? "workspace.sftp.leftSource" : "workspace.sftp.rightSource")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const id = useId()
  const nameOf = (source: Source) => typeof source === "string" ? t(`workspace.sftp.${source}`) : source.name
  const name = fallback ?? t(value === "hosts" ? "workspace.sftp.chooseHost" : "workspace.sftp.local")
  const Icon = value === "local" ? Laptop : Server
  const filter = query.trim().toLowerCase()
  const items: Source[] = open ? ["local" as const, ...hosts].filter(item => {
    const text = item === "local" ? `Local ${nameOf(item)}` : `${item.name} ${item.username}@${item.host}`
    return text.toLowerCase().includes(filter)
  }) : []
  const enabled = items.filter(item => key(item) !== blocked)
  const active = enabled[index] ?? enabled[0]
  const activeId = active ? `${id}-${items.indexOf(active)}` : undefined

  function show() {
    setQuery("")
    const choices = ["local" as const, ...hosts].filter(item => key(item) !== blocked)
    setIndex(Math.max(0, choices.findIndex(item => key(item) === value)))
    setOpen(true)
  }
  function close() {
    setOpen(false)
    trigger.current?.focus()
  }
  function choose(source: Source) {
    if (key(source) === blocked) return
    close()
    if (key(source) !== value) onChoose(side, source)
  }
  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      if (event.target instanceof Node && !box.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("focusin", outside)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("focusin", outside)
    }
  }, [open])
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" })
  }, [activeId, query])

  return <div className="source-box" ref={box} onKeyDown={event => {
    if (event.key === "Escape" && open && !event.nativeEvent.isComposing) {
      event.stopPropagation()
      close()
    }
  }}>
    <button type="button" className="source-trigger" ref={trigger} aria-label={`${label}: ${name}`} title={`${label}: ${name}`}
      aria-expanded={open} aria-haspopup="dialog" onClick={() => open ? close() : show()}
      onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); show() } }}>
      <Icon size={17} aria-hidden="true" /><span>{name}</span><ChevronDown size={14} aria-hidden="true" />
    </button>
    {open && <div className="source-menu" role="dialog" aria-label={label}>
      <div className="source-search"><Search size={15} aria-hidden="true" />
        <input autoFocus role="combobox" aria-expanded="true" aria-controls={id} aria-autocomplete="list"
          aria-label={t("workspace.sftp.filterHosts")} placeholder={t("workspace.sftp.searchSource")}
          aria-activedescendant={activeId} value={query}
          onChange={event => { setQuery(event.target.value); setIndex(0) }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Enter" && active) { event.preventDefault(); choose(active) }
            if (enabled.length && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
              event.preventDefault()
              setIndex((enabled.indexOf(active) + (event.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length)
            }
          }} />
      </div>
      <div role="listbox" id={id} aria-label={label}>
        {items.map((item, i) => {
          const ItemIcon = item === "local" ? Laptop : Server
          return <div role="option" id={`${id}-${i}`} key={key(item)} aria-selected={value === key(item)}
            aria-disabled={key(item) === blocked} data-highlight={item === active} data-first={items[0] === "local" && i === 1}
            onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
            <ItemIcon size={16} aria-hidden="true" />
            <div><strong>{nameOf(item)}</strong>{typeof item !== "string" && <small>{item.username}@{item.host}</small>}</div>
            {value === key(item) && <Check aria-hidden="true" size={16} />}
          </div>
        })}
      </div>
      {!items.length && <p role="status">{t("workspace.sftp.sourceEmpty")}</p>}
    </div>}
  </div>
}
