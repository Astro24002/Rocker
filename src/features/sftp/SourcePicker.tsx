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
  onChoose(side: PaneSide, source: Source): void
}

function key(source: Source) {
  return typeof source === "string" ? source : `host:${source.id}`
}

export function SourcePicker({ side, hosts, value, fallback, onChoose }: SourcePickerProps) {
  const { t } = useI18n()
  const label = t(side === "left" ? "workspace.sftp.leftSource" : "workspace.sftp.rightSource")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const id = useId()
  const nameOf = (source: Source) => typeof source === "string" ? t(`workspace.sftp.${source}`) : source.name
  const name = fallback ?? t("workspace.sftp.local")
  const Icon = value === "local" ? Laptop : Server
  const filter = query.trim().toLowerCase()
  const items: Source[] = !open ? [] : filter
    ? hosts.filter(host => `${host.name} ${host.username}@${host.host}`.toLowerCase().includes(filter))
    : ["local", "hosts", ...hosts]
  const active = items[index]

  function show() {
    setQuery("")
    setIndex(value === "local" ? 0 : value === "hosts" ? 1 : hosts.findIndex(host => key(host) === value) + 2)
    setOpen(true)
  }
  function close() {
    setOpen(false)
    trigger.current?.focus()
  }
  function choose(source: Source) {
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
    if (open) document.getElementById(`${id}-${index}`)?.scrollIntoView?.({ block: "nearest" })
  }, [open, id, index, query])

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
          aria-activedescendant={active ? `${id}-${index}` : undefined} value={query}
          onChange={event => { setQuery(event.target.value); setIndex(0) }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Enter" && active) { event.preventDefault(); choose(active) }
            if (items.length && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
              event.preventDefault()
              setIndex((index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length)
            }
          }} />
      </div>
      <div role="listbox" id={id} aria-label={label}>
        {items.map((item, i) => {
          const ItemIcon = item === "local" ? Laptop : Server
          return <div role="option" id={`${id}-${i}`} key={key(item)} aria-selected={value === key(item)}
            data-highlight={i === index} data-first={!filter && i === 2}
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
