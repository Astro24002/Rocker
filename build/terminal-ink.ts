import type { Plugin } from 'vite'

// addon-webgl 0.19 has no public per-glyph paint hook. Scope the adapter to
// the two atlas draws (ordinary text and repositioned underscore). Fail on
// dependency drift rather than silently shipping a DOM-only effect.
export function adaptAtlas(source: string): string {
  const target = 'this._tmpCtx.fillText('
  const bold = 'this._workAttributeData.isBold()'
  const parts = source.split(target)
  if (parts.length !== 3 || !source.includes('this._config.colors.foreground') || !source.includes(bold)) {
    throw new Error('Review @xterm/addon-webgl atlas drawing before updating the Forest adapter')
  }
  return `import { drawForestGlyph } from "@/features/terminal/forest-ink";\n` +
    parts.join(`drawForestGlyph(this._tmpCtx,this._config,!!${bold},`)
}

export function terminalInk(): Plugin {
  return {
    name: 'rocker-terminal-ink',
    enforce: 'pre',
    config: () => ({ optimizeDeps: { exclude: ['@xterm/addon-webgl'] } }),
    transform(code, id) {
      if (id.split('?')[0].endsWith('/@xterm/addon-webgl/lib/addon-webgl.mjs')) {
        return { code: adaptAtlas(code), map: null }
      }
    }
  }
}
