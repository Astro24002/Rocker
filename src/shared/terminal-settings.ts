export const terminalTypes = ['xterm-256color', 'xterm', 'vt100'] as const
// Keep bundled families distinct from a user's same-named local installation.
export const bundledTerminalFonts = [
  'Rocker JetBrains Mono', 'Rocker Cascadia Mono', 'Rocker Fira Code', 'Rocker Source Code Pro', 'Rocker IBM Plex Mono'
] as const
export const defaultTerminalFont = bundledTerminalFonts[0]

export function resolveTerminalFont(value: string) {
  const family = value.trim().replace(/^Rocker /i, '').toLowerCase()
  return bundledTerminalFonts.find(name => name.slice('Rocker '.length).toLowerCase() === family) ?? defaultTerminalFont
}

export const terminalFontSizeRange = { min: 12, max: 18, default: 13 } as const

export function clampTerminalFontSize(value: number): number {
  if (!Number.isFinite(value)) return terminalFontSizeRange.default
  return Math.max(terminalFontSizeRange.min, Math.min(terminalFontSizeRange.max, Math.round(value)))
}

export const keywordColors = ['#ff7775', '#f6ca59', '#9ed56b', '#65adff', '#a598ff', '#ee85b9'] as const
export const platformScript = 'if [ -r /etc/os-release ]; then\n  cat /etc/os-release\nelse\n  uname -s\nfi'

export interface TerminalSettings {
  copyOnSelect: boolean
  brightBold: boolean
  terminalType: typeof terminalTypes[number]
  highlightKeywords: boolean
  keywordColors: readonly string[]
  detectHostOs: boolean
  keepaliveSeconds: number
}

export const terminalDefaults: TerminalSettings = {
  copyOnSelect: true, brightBold: true, terminalType: 'xterm-256color',
  highlightKeywords: true, keywordColors, detectHostOs: true, keepaliveSeconds: 15
}

export function terminalSettingsPatch(value: Record<string, unknown>): Partial<TerminalSettings> {
  const patch: Partial<TerminalSettings> = {}
  for (const key of ['copyOnSelect', 'brightBold', 'highlightKeywords', 'detectHostOs'] as const) {
    if (typeof value[key] === 'boolean') patch[key] = value[key]
  }
  const type = terminalTypes.find(item => item === value.terminalType)
  if (type) patch.terminalType = type
  const colors = value.keywordColors
  if (Array.isArray(colors) && colors.length === keywordColors.length &&
      [...colors].every(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))) patch.keywordColors = [...colors]
  const interval = value.keepaliveSeconds
  if (typeof interval === 'number' && Number.isInteger(interval) && interval >= 0 && interval <= 3600) patch.keepaliveSeconds = interval
  return patch
}
