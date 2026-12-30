import { FitAddon } from "@xterm/addon-fit"
import { Terminal } from "@xterm/xterm"
import { useCallback, useEffect, useRef, type ClipboardEvent as ReactClipboardEvent, type KeyboardEvent as ReactKeyboardEvent } from "react"
import type { TerminalDimensions } from "../../../electron/ssh/types"
import type { TerminalCommandSurface } from "../commands/command-registry"
import type { SshWorkspaceSession } from "./session-state"
import { createTerminalSearchAdapter, TerminalSearchController } from "./terminal-search"
import { readRockerTerminalTheme } from "./terminal-theme"
import { TerminalController, type TerminalPreferences } from "./terminal-controller"
import { useTerminalPaste } from './use-terminal-paste'
import { highlightViewport } from './terminal-highlights'
import { attachTerminalGrid } from './terminal-grid'
import { copyOsc52 } from './osc52'

import { initialFontFamily, isBundledFont, loadBundledFont, terminalFontFamily } from './terminal-font'

export interface TerminalViewProps {
  session: SshWorkspaceSession
  visible: boolean
  activeId?: string
  preferences: TerminalPreferences
  onInput(data: string): void
  onResize(dimensions: TerminalDimensions): void
  onAck(channelGeneration: number, sequence: number): void
  onController(sessionId: string, controller: TerminalController | undefined): void
  onSearchController?(sessionId: string, controller: TerminalSearchController | undefined): void
  onCommandSurface?(sessionId: string, surface: TerminalCommandSurface | undefined): void
  onContextMenu?(event: MouseEvent): void
  themeId?: string
}

export function TerminalView(props: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const resettingPaste = useRef(false)
  const controllerRef = useRef<TerminalController | null>(null)
  const propsRef = useRef(props)
  const frameRef = useRef<number | undefined>(undefined)
  const fitHiddenRef = useRef(false)
  const {paste, dialog} = useTerminalPaste(terminalRef, props.session.id, props.session.channelGeneration,
    props.visible && props.session.state === 'connected', props.activeId, props.preferences.locale ?? 'en', resettingPaste)

  propsRef.current = props

  const scheduleFit = useCallback((includeHidden = false) => {
    if (includeHidden) fitHiddenRef.current = true
    if (frameRef.current !== undefined) return
    const run = (): void => {
      frameRef.current = undefined
      const shouldFit = fitHiddenRef.current || propsRef.current.visible
      fitHiddenRef.current = false
      if (shouldFit) controllerRef.current?.fit()
    }
    if (typeof window.requestAnimationFrame === "function") {
      frameRef.current = window.requestAnimationFrame(run)
      return
    }
    frameRef.current = 0
    queueMicrotask(run)
  }, [])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const terminal = new Terminal({
      allowProposedApi: true,
      drawBoldTextInBrightColors: propsRef.current.preferences.brightBold !== false,
      cursorBlink: propsRef.current.preferences.cursorBlink,
      cursorStyle: propsRef.current.preferences.cursorStyle,
      disableStdin: propsRef.current.session.state !== "connected",
      fontFamily: initialFontFamily(propsRef.current.preferences.fontFamily),
      fontSize: propsRef.current.preferences.fontSize,
      lineHeight: 1,
      customGlyphs: true,
      scrollback: propsRef.current.preferences.scrollback,
      theme: readRockerTerminalTheme(container)
    })
    const terminalOptions = terminal.options
    let selectedFont: string | undefined
    const applyFont = (name: string) => {
      if (selectedFont === name) return
      selectedFont = name
      const family = initialFontFamily(name)
      if (!isBundledFont(name) || family !== 'monospace') {
        terminalOptions.fontFamily = family
        return
      }
      void loadBundledFont(name).then(ready => {
        if (terminalRef.current !== terminal || selectedFont !== name) return
        terminalOptions.fontFamily = ready ? terminalFontFamily(name) : 'monospace'
        scheduleFit()
      })
    }
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(container)
    const grid = attachTerminalGrid(terminal, scheduleFit)
    resettingPaste.current = false
    const searchController = new TerminalSearchController(props.session.id, createTerminalSearchAdapter(terminal))

    const controller = new TerminalController(
      props.session.id,
      {
        write: (bytes, done) => terminal.write(bytes, done),
        resetPasteMode: () => {
          // Cancel any unfinished escape sequence before resetting the replacement shell.
          resettingPaste.current = true
          terminal.write('\x18\x1b[?47l\x1b[?2004l', () => { if (terminalRef.current === terminal) resettingPaste.current = false })
        },
        focus: () => terminal.focus(),
        dispose: () => terminal.dispose(),
        setDisableStdin: (disabled) => { terminal.options.disableStdin = disabled },
        setPreferences: (preferences) => {
          applyFont(preferences.fontFamily)
          terminalOptions.fontSize = preferences.fontSize
          terminalOptions.drawBoldTextInBrightColors = preferences.brightBold !== false
          terminalOptions.scrollback = preferences.scrollback
          terminalOptions.cursorStyle = preferences.cursorStyle
          terminalOptions.cursorBlink = preferences.cursorBlink
        }
      },
      {
        fit: () => {
          fitAddon.fit()
          grid.checkCanvas()
        },
        dimensions: () => {
          const dimensions = fitAddon.proposeDimensions()
          return dimensions ? { cols: dimensions.cols, rows: dimensions.rows } : undefined
        }
      },
      {
        isForeground: () => {
          const current = propsRef.current
          return current.visible && current.activeId === props.session.id && current.session.state === 'connected' &&
            document.visibilityState === 'visible' && document.hasFocus() && container.contains(document.activeElement)
        },
        onInput: (data) => propsRef.current.onInput(data),
        onResize: (dimensions) => propsRef.current.onResize(dimensions),
        onAck: (channelGeneration, sequence) => propsRef.current.onAck(channelGeneration, sequence)
      }
    )
    controller.setChannelGeneration(propsRef.current.session.channelGeneration)
    controller.setConnected(propsRef.current.session.state === "connected")
    controller.attach()
    const directoryHandler = terminal.parser?.registerOscHandler(7, uri => {
      controller.reportDirectory(uri)
      return true
    })
    const clipboardHandler = terminal.parser?.registerOscHandler(52, data => {
      if (controller.canWriteClipboard()) void copyOsc52(data)
      return true
    })
    const revokeClipboard = () => controller.revokeClipboard()
    container.addEventListener('focusout', revokeClipboard)
    window.addEventListener('blur', revokeClipboard)
    terminalRef.current = terminal
    controllerRef.current = controller
    propsRef.current.onController(props.session.id, controller)
    propsRef.current.onSearchController?.(props.session.id, searchController)
    const commandSurface: TerminalCommandSurface = {
      hasSelection: () => terminal.hasSelection(),
      copy: () => {
        const selection = terminal.getSelection()
        if (selection) return navigator.clipboard?.writeText(selection)
      },
      paste,
      selectAll: () => terminal.selectAll(),
      clear: () => terminal.clear(),
      focus: () => controller.focus()
    }
    propsRef.current.onCommandSurface?.(props.session.id, commandSurface)

    const dataDisposable = terminal.onData((data) => controller.sendInput(data))
    let audio: AudioContext | undefined
    let lastBell = -Infinity
    const bell = terminal.onBell(() => {
      if (!propsRef.current.preferences.terminalBell || !window.AudioContext || performance.now() - lastBell < 200) return
      lastBell = performance.now()
      audio ??= new AudioContext()
      const tone = audio.createOscillator()
      const gain = audio.createGain()
      gain.gain.setValueAtTime(0.07, audio.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.1)
      tone.connect(gain).connect(audio.destination)
      tone.start()
      tone.stop(audio.currentTime + 0.1)
    })
    let selecting = false
    const beginSelection = (event: MouseEvent) => { selecting = event.button === 0 }
    const finishSelection = (event: MouseEvent) => {
      if (!selecting || event.button !== 0) return
      selecting = false
      // xterm finalizes its range in the document mouseup handler.
      window.setTimeout(() => {
        if (terminalRef.current !== terminal || !propsRef.current.visible || propsRef.current.preferences.copyOnSelect === false) return
        void Promise.resolve(commandSurface.copy()).catch(() => undefined)
      })
    }
    container.addEventListener('mousedown', beginSelection, true)
    document.addEventListener('mouseup', finishSelection)
    terminal.attachCustomKeyEventHandler((event) => {
      if (!event.altKey && event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'v') {
        event.preventDefault()
        if (event.type === 'keydown' && !event.repeat) void paste()
        return false
      }
      if (isCopyShortcut(event, terminal)) {
        event.preventDefault()
        if (!event.type || event.type === 'keydown') void Promise.resolve(commandSurface.copy()).catch(() => undefined)
        return false
      }
      if (!isInterruptKey(event, terminal)) return true
      event.preventDefault()
      if (!event.type || event.type === 'keydown') controller.sendInput("\u0003")
      return false
    })
    const observer = typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(() => scheduleFit())
    observer?.observe(container)
    scheduleFit(true)

    return () => {
      container.removeEventListener('mousedown', beginSelection, true)
      document.removeEventListener('mouseup', finishSelection)
      observer?.disconnect()
      grid.dispose()
      directoryHandler?.dispose()
      clipboardHandler?.dispose()
      container.removeEventListener('focusout', revokeClipboard)
      window.removeEventListener('blur', revokeClipboard)
      dataDisposable.dispose()
      bell.dispose()
      void audio?.close()
      if (frameRef.current !== undefined && frameRef.current !== 0 && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frameRef.current)
      }
      frameRef.current = undefined
      fitHiddenRef.current = false
      searchController.dispose()
      propsRef.current.onSearchController?.(props.session.id, undefined)
      propsRef.current.onCommandSurface?.(props.session.id, undefined)
      controller.dispose()
      if (controllerRef.current === controller) controllerRef.current = null
      if (terminalRef.current === terminal) terminalRef.current = null
      propsRef.current.onController(props.session.id, undefined)
    }
  }, [props.session.id, scheduleFit, paste])

  useEffect(() => {
    if (terminalRef.current && props.visible && props.preferences.highlightKeywords !== false) {
      return highlightViewport(terminalRef.current, props.preferences.keywordColors)
    }
  }, [props.session.id, props.visible, props.preferences.highlightKeywords, props.preferences.keywordColors])

  useEffect(() => {
    const controller = controllerRef.current
    if (!controller) return
    controller.setChannelGeneration(props.session.channelGeneration)
    controller.setConnected(props.session.state === "connected")
  }, [props.session.channelGeneration, props.session.state])

  useEffect(() => {
    controllerRef.current?.applyPreferences(props.preferences)
    scheduleFit()
  }, [props.preferences, scheduleFit])

  useEffect(() => {
    const terminal = terminalRef.current
    const container = containerRef.current
    if (!terminal || !container) return
    terminal.options.theme = readRockerTerminalTheme(container)
  }, [props.themeId])

  useEffect(() => {
    if (props.visible) scheduleFit()
  }, [props.visible, scheduleFit])

  const handlePaste = (event: ReactClipboardEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    const text = event.clipboardData.getData("text/plain")
    void paste(text)
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget || !isInterruptKey(event.nativeEvent, terminalRef.current)) return
    event.preventDefault()
    controllerRef.current?.sendInput("\u0003")
  }

  return (
    <><div
      aria-hidden={props.visible ? undefined : true}
      className="terminal-surface"
      data-active={props.visible}
      data-session-id={props.session.id}
      data-theme={props.themeId}
      data-testid="terminal-surface"
      data-visible={props.visible}
      onClick={() => controllerRef.current?.focus()}
      onContextMenu={(event) => {
        event.preventDefault()
        if (!event.shiftKey && props.preferences.copyOnSelect !== false) void paste()
        else props.onContextMenu?.(event.nativeEvent)
      }}
      onKeyDown={handleKeyDown}
      onPasteCapture={handlePaste}
      ref={containerRef}
      style={props.visible ? undefined : hiddenSurfaceStyle}
      tabIndex={0}
    />{dialog}</>
  )
}

const hiddenSurfaceStyle = {
  position: "absolute" as const,
  inset: 0,
  visibility: "hidden" as const,
  pointerEvents: "none" as const
}

function isCopyShortcut(event: globalThis.KeyboardEvent, terminal: Pick<Terminal, "hasSelection" | "getSelection">): boolean {
  if (!terminal.hasSelection() || event.altKey || event.key.toLowerCase() !== "c") return false
  return (event.ctrlKey && event.shiftKey && !event.metaKey) || (event.metaKey && !event.ctrlKey)
}

function isInterruptKey(event: globalThis.KeyboardEvent, terminal: Pick<Terminal, "hasSelection"> | null): boolean {
  return event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "c" && !terminal?.hasSelection()
}
