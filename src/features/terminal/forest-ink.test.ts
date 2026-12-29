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

it.each([1, 1.25, 2])('outlines only regular Forest glyphs at %sx device scale', devicePixelRatio => {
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
      drawForestGlyph(ctx, {...config, devicePixelRatio}, false, 'g', 2, 3)
      expect(ctx.fillText).toHaveBeenCalledExactlyOnceWith('g', 2, 3)
      expect(ctx.strokeText).toHaveBeenCalledExactlyOnceWith('g', 2, 3)
      expect(ctx.strokeStyle).toBe(color)
      expect(ctx.lineWidth).toBeCloseTo((greens.includes(color) ? 0.12 : 0.20) * devicePixelRatio)
      expect(ctx.restore).toHaveBeenCalledOnce()

      const bold = context(color)
      drawForestGlyph(bold, {...config, devicePixelRatio}, true, 'g', 2, 3)
      expect(bold.fillText).toHaveBeenCalledExactlyOnceWith('g', 2, 3)
      expect(bold.strokeText).not.toHaveBeenCalled()
    }
  } finally { style.remove() }
})

it('respects dim green and skips non-Forest palettes', () => {
  const ctx = context('rgba(100, 189, 134, 0.5)')
  drawForestGlyph(ctx, config, false, 'a', 0, 1)
  expect(ctx.strokeStyle).toBe(ctx.fillStyle)
  expect(ctx.lineWidth).toBe(0.24)
  ctx.fillStyle = '#ff7775'
  drawForestGlyph(ctx, {...config, colors:{...config.colors, foreground:{rgba:0xffffffff}}}, false, 'b', 0, 1)
  expect(ctx.fillText).toHaveBeenCalledTimes(2)
  expect(ctx.strokeText).toHaveBeenCalledExactlyOnceWith('a', 0, 1)
})

it('adapts both installed atlas calls and fails on unexpected renderer changes', () => {
  const module = readFileSync('node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs', 'utf8')
  const adapted = adaptAtlas(module)
  expect(adapted.split('drawForestGlyph(this._tmpCtx,this._config,!!this._workAttributeData.isBold(),')).toHaveLength(3)
  expect(() => adaptAtlas(module.replaceAll('this._workAttributeData.isBold()', 'false'))).toThrow('Review')
  expect(adapted).toContain('this._ctx.fillText(')
  expect(() => adaptAtlas('')).toThrow('Review')
})
