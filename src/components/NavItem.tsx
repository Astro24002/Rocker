import type { LucideIcon } from "lucide-react"

interface NavItemProps {
  icon: LucideIcon
  label: string
  active: boolean
  theme?: string
  count?: number
  description?: string
  onClick(): void
}

export function NavItem({ icon: Icon, label, active, theme, onClick, count, description }: NavItemProps) {
  return (
    <button aria-current={active ? "page" : undefined} aria-label={label} aria-description={description} className="nav-item" data-active={active} data-theme={active ? theme : undefined} title={description ? `${label}: ${description}` : label} type="button" onClick={onClick}>
      <Icon aria-hidden="true" size={20} strokeWidth={1.8} />
      <span>{label}</span>
      {!!count && <b className="nav-count" data-wide={count >= 10} aria-hidden="true">{count}</b>}
    </button>
  )
}
