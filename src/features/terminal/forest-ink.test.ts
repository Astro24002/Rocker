import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { adaptAtlas } from '../../../build/terminal-ink'
import { drawForestGlyph } from './forest-ink'
import { keywordColors } from '../../shared/terminal-settings'
import { readRockerTerminalTheme } from './terminal-theme'

function context(fillStyle: string) {
  return { fillStyle, strokeStyle: '', lineWidth: 1, fillText: vi.fn(), strokeText: vi.fn(), save: vi.fn(), restore: vi.fn() }
}
const config = {devicePixelRatio: 2, colors: {foreground:{rgba:0x64bd86ff}, background:{rgba:0x1f1f1fff}}}

it('leaves four Forest greens alone and paints every other preset in the same color at device scale', () => {
  const style = document.createElement('style')
  style.textContent = readFileSync('src/styles/tokens.css', 'utf8')
  document.head.append(style)
  try {
    const { background, cursor, selectionBackground, ...foregrounds } = readRockerTerminalTheme()
    const colors = [...Object.values(foregrounds).filter((value): value is string => typeof value === 'string'), ...keywordColors]
    expect(colors).toHaveLength(23)
    const greens = ['#64bd86', '#59b97f', '#78cf99', '#9ed56b']
    expect(colors.filter(value => greens.includes(value))).toEqual(greens)
    for (const color of colors) {
      const ctx = context(color)
      drawForestGlyph(ctx, config, 'g', 2, 3)
      expect(ctx.fillText).toHaveBeenCalledExactlyOnceWith('g', 2, 3)
      if (greens.includes(color)) {
        expect(ctx.strokeText).not.toHaveBeenCalled()
      } else {
        expect(ctx.strokeText).toHaveBeenCalledExactlyOnceWith('g', 2, 3)
        expect(ctx.strokeStyle).toBe(color)
        expect(ctx.lineWidth).toBe(0.64)
        expect(ctx.restore).toHaveBeenCalledOnce()
      }
    }
  } finally { style.remove() }
})

it('respects dim green and skips non-Forest palettes', () => {
  const ctx = context('rgba(100, 189, 134, 0.5)')
  drawForestGlyph(ctx, config, 'a', 0, 1)
  ctx.fillStyle = '#ff7775'
  drawForestGlyph(ctx, {...config, colors:{...config.colors, foreground:{rgba:0xffffffff}}}, 'b', 0, 1)
  expect(ctx.fillText).toHaveBeenCalledTimes(2)
  expect(ctx.strokeText).not.toHaveBeenCalled()
})

it('adapts both installed atlas calls and fails on unexpected renderer changes', () => {
  const module = readFileSync('node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs', 'utf8')
  const adapted = adaptAtlas(module)
  expect(adapted.match(/drawForestGlyph\(this\._tmpCtx,this\._config,/g)).toHaveLength(2)
  expect(adapted).toContain('this._ctx.fillText(')
  expect(() => adaptAtlas('')).toThrow('Review')
})
