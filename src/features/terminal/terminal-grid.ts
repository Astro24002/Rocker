import { WebglAddon } from '@xterm/addon-webgl'
import type { IDisposable, Terminal } from '@xterm/xterm'

export const shellLineHeight = 1.2

export function attachTerminalGrid(terminal: Terminal, scheduleFit: () => void) {
  const bufferChange = terminal.buffer.onBufferChange(buffer => {
    const height = buffer.type === 'alternate' ? 1 : shellLineHeight
    if (terminal.options.lineHeight === height) return
    terminal.options.lineHeight = height
    scheduleFit()
  })

  let renderer: WebglAddon | undefined
  let contextLoss: IDisposable | undefined
  let check: number | undefined

  function fallback() {
    if (!renderer) return
    const failed = renderer
    renderer = undefined
    contextLoss?.dispose()
    window.clearTimeout(check)
    // Disposing the addon reinstates xterm's DOM renderer on the same buffer.
    failed.dispose()
    scheduleFit()
  }

  try {
    renderer = new WebglAddon()
    contextLoss = renderer.onContextLoss(fallback)
    terminal.loadAddon(renderer)
  } catch {
    fallback()
  }

  // Wait for xterm's device-pixel observer after a fit or a display change.
  function checkCanvas() {
    if (!renderer) return
    window.clearTimeout(check)
    check = window.setTimeout(() => {
      const canvas = terminal.element?.querySelector<HTMLCanvasElement>('.xterm-screen > canvas:not(.xterm-link-layer)')
      if (!canvas) return
      const { width, height } = canvas.getBoundingClientRect()
      if (!width || !height) return
      const scale = window.devicePixelRatio
      if (Math.abs(canvas.width - width * scale) > 2 || Math.abs(canvas.height - height * scale) > 2) fallback()
    }, 170)
  }

  window.addEventListener('resize', checkCanvas)
  return {
    checkCanvas,
    dispose() {
      window.removeEventListener('resize', checkCanvas)
      window.clearTimeout(check)
      bufferChange.dispose()
      contextLoss?.dispose()
      // Terminal.dispose owns addons still registered at unmount.
      renderer = undefined
    }
  }
}
