import type { IMarker, Terminal } from '@xterm/xterm'
import { keywordColors } from '../../shared/terminal-settings'

const terms = ['error', 'warning', 'ok', 'info', 'debug']
const pattern = /\b(?:error|warning|ok|info|debug|(?:\d{1,3}\.){3}\d{1,3}|(?:[\da-f]{2}-){5}[\da-f]{2})\b|(?<![\w:])(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}(?![\w:])/gi

export function keywordMatches(text: string) {
  const matches = []
  for (const match of text.matchAll(pattern)) {
    const word = match[0].toLowerCase()
    if (word.includes('.') && word.split('.').some(n => Number(n) > 255)) continue
    if (word.includes(':') && !/^(?:[\da-f]{2}:){5}[\da-f]{2}$/.test(word)) {
      if (!word.includes('::') && word.split(':').length !== 8) continue
      // Use the built-in IPv6 parser, without making a network request.
      try { new URL(`http://[${word}]/`) } catch { continue }
    }
    const index = terms.indexOf(word)
    matches.push({start:match.index, width:word.length, color:index < 0 ? 5 : index})
  }
  return matches
}

// Decorate only the viewport after xterm parses output. Never insert ANSI into the byte stream.
export function highlightViewport(terminal: Terminal, colors: readonly string[] = keywordColors) {
  if (!terminal.registerDecoration) return
  const marks = new Map<string, IMarker>()
  let frame: number | undefined
  const update = () => {
    frame = undefined
    const buffer = terminal.buffer.active
    const stale = new Set(marks.keys())
    const cell = buffer.getNullCell()
    const first = buffer.viewportY
    const end = Math.min(buffer.length, first + terminal.rows)
    let count = 0
    for (let row = first; buffer.type === 'normal' && row < end && count < 512; row++) {
      const line = buffer.getLine(row)
      if (!line) continue
      const matches = keywordMatches(line.translateToString(true))
      if (!matches.length) continue
      // Regex indices count UTF-16 units. CJK, emoji and combining cells use different column widths.
      let offset = 0, x = 0
      for (const match of matches) {
        if (count >= 512) break
        while (offset < match.start && x < terminal.cols) {
          const before = line.getCell(x++, cell)
          if (before?.getWidth()) offset += before.getChars().length || 1
        }
        if (offset !== match.start || x + match.width > terminal.cols) continue
        let plain = true
        for (let i = x; i < x + match.width; i++) {
          const part = line.getCell(i, cell)
          if (!part?.isFgDefault() || part.isInverse() || part.isInvisible()) { plain = false; break }
        }
        if (!plain) continue
        count++
        const key = `${row}:${x}:${match.width}:${match.color}`
        stale.delete(key)
        const existing = marks.get(key)
        if (existing && !existing.isDisposed && existing.line === row) continue
        existing?.dispose()
        const marker = terminal.registerMarker(row - buffer.baseY - buffer.cursorY)
        if (!marker) continue
        const decoration = terminal.registerDecoration({marker, x, width:match.width, foregroundColor:colors[match.color]})
        if (decoration) marks.set(key, marker)
        else marker.dispose()
      }
    }
    for (const key of stale) {
      marks.get(key)?.dispose()
      marks.delete(key)
    }
  }
  const schedule = () => { if (frame === undefined) frame = requestAnimationFrame(update) }
  const listeners = [terminal.onWriteParsed(schedule), terminal.onScroll(schedule), terminal.onResize(schedule)]
  schedule()
  return () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    for (const listener of listeners) listener.dispose()
    for (const item of marks.values()) item.dispose()
    marks.clear()
  }
}
