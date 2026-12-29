import { Search, X } from "lucide-react"
import { useRef, type ReactNode } from "react"
import { useI18n } from "../../i18n"

export function FileSearch({ title, query, change, locations, hosts }: { title: string; query: string; change(value: string): void; locations?: boolean; hosts?: boolean }) {
  const { t } = useI18n()
  const field = useRef<HTMLInputElement>(null)
  const label = t(locations ? "workspace.sftp.searchLocations" : hosts ? "workspace.sftp.filterHosts" : "workspace.sftp.searchFiles")
  const clear = t("workspace.sftp.clearSearch")
  return <div className="sftp-file-search">
    <Search size={15} aria-hidden="true" />
    <input ref={field} type="search" autoComplete="off" spellCheck={false} aria-label={`${title}: ${label}`}
      placeholder={label} value={query} onChange={event => change(event.target.value)}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || !query) return
        event.preventDefault()
        event.stopPropagation()
        change("")
      }} />
    {query && <button type="button" aria-label={`${title}: ${clear}`} title={clear} onClick={() => {
      change("")
      field.current?.focus()
    }}><X size={14} aria-hidden="true" /></button>}
  </div>
}

export function MatchedName({ name, query }: { name: string; query: string }) {
  const parts: ReactNode[] = []
  const lower = name.toLocaleLowerCase()
  let start = 0
  if (query) {
    for (let index = lower.indexOf(query); index >= 0; index = lower.indexOf(query, start)) {
      parts.push(name.slice(start, index))
      start = index + query.length
      parts.push(<strong key={index}>{name.slice(index, start)}</strong>)
    }
  }
  return <span className="sftp-match" title={name}>{parts}{name.slice(start)}</span>
}

const month = new Intl.DateTimeFormat("en-US", { month: "short" })
const pad = (n: number) => String(n).padStart(2, "0")

export function ModifiedDate({ value }: { value?: string }) {
  const date = value && new Date(value)
  if (!date || Number.isNaN(date.getTime())) return "-"
  const year = date.getFullYear()
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const day = `${month.format(date)} ${pad(date.getDate())}`
  const full = `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}:${pad(date.getSeconds())}`
  return <time dateTime={value} title={full} aria-label={full}><span>{day}</span>{" "}{year === new Date().getFullYear() ? time : year}</time>
}
