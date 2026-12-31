import { bundledTerminalFonts } from '../../shared/terminal-settings'

export function isBundledFont(name: string) {
  return bundledTerminalFonts.some(item => item === name)
}

export function terminalFontFamily(preferred: string) {
  const family = preferred.trim()
  return !family || /(?:^|,)\s*monospace$/i.test(family) ? family || 'monospace' : `${family}, monospace`
}

// xterm measures and caches cells at open. Do not measure a fallback as a bundled face.
const loaded = new Set<string>()
export function initialFontFamily(name: string) {
  return isBundledFont(name) && !loaded.has(name) ? 'monospace' : terminalFontFamily(name)
}

export async function loadBundledFont(name: string): Promise<boolean> {
  if (!isBundledFont(name)) return false
  if (loaded.has(name)) return true
  try {
    const faces = await Promise.all([400, 700].map(weight => document.fonts.load(`${weight} 13px "${name}"`)))
    if (faces.some(group => !group.length)) return false
    loaded.add(name)
    return true
  } catch {
    return false
  }
}
