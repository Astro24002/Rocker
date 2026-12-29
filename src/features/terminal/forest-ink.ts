// WebGL caches glyphs in device pixels. Only paint into xterm's atlas, never
// change the font, advance width, cell grid or another canvas in the window.
type GlyphContext = Pick<CanvasRenderingContext2D, 'fillText' | 'strokeText' | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'save' | 'restore'>
type AtlasConfig = {
  devicePixelRatio: number
  colors: { foreground: { rgba: number }, background: { rgba: number } }
}

export function drawForestGlyph(context: GlyphContext, config: AtlasConfig, bold: boolean, text: string, x: number, y: number) {
  context.fillText(text, x, y)
  if (bold) return
  const { foreground, background } = config.colors
  if (foreground.rgba >>> 8 !== 0x64bd86 || background.rgba >>> 8 !== 0x1f1f1f) return
  const color = context.fillStyle
  // Chromium serializes opaque colors as hex and dim colors as rgba().
  if (typeof color !== 'string') return
  const green = /^(?:#(?:64bd86|59b97f|78cf99|9ed56b)$|rgba\((?:100, 189, 134|89, 185, 127|120, 207, 153|158, 213, 107),)/i.test(color)
  context.save()
  try {
    context.strokeStyle = color
    context.lineWidth = (green ? 0.12 : 0.20) * config.devicePixelRatio
    context.strokeText(text, x, y)
  } finally {
    context.restore()
  }
}
