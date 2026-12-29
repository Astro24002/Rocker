import { bundledTerminalFonts } from '../../shared/terminal-settings'

export const systemFontCandidates = [
  'Consolas', 'Menlo', 'SFMono-Regular', 'DejaVu Sans Mono', 'Liberation Mono', 'Courier New',
  'Source Code Pro', 'Ubuntu Mono', 'Fira Code', 'Monaco', 'JetBrains Mono', 'Cascadia Mono'
]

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

export async function hasSystemFont(name: string) {
  if (name === 'monospace' || typeof FontFace === 'undefined') return true
  // local() accepts full and PostScript names. Never interpret an imported name as a URL.
  if (!name || /["\\\r\n\f]/.test(name)) return false
  const regular = name.replaceAll(' ', '') + '-Regular'
  try {
    await new FontFace('LocalFontCheck', `local("${name}"),local("${name} Regular"),local("${regular}")`).load()
    return true
  } catch {
    return false
  }
}
