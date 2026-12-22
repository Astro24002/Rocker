import { FitAddon } from "@xterm/addon-fit"
import { Terminal } from "@xterm/xterm"
import { useCallback, useEffect, useRef, type ClipboardEvent as ReactClipboardEvent, type KeyboardEvent as ReactKeyboardEvent } from "react"
import type { TerminalDimensions } from "../../../electron/ssh/types"
import type { TerminalCommandSurface } from "../commands/command-registry"
import type { SshWorkspaceSession } from "./session-state"
import { createTerminalSearchAdapter, TerminalSearchController } from "./terminal-search"
import { readRockerTerminalTheme } from "./terminal-theme"
import { TerminalController, type TerminalPreferences } from "./terminal-controller"

type TerminalOptionsWithBell = ConstructorParameters<typeof Terminal>[0] & { bellStyle?: "sound" | "none" }
type TerminalRuntimeOptions = TerminalOptionsWithBell & { bellStyle: "sound" | "none" }

function terminalFontFamily(preferred: string): string {
  const family = preferred.trim()
  return !family || /(?:^|,)\s*monospace$/i.test(family) ? family || "monospace" : `${family}, monospace`
}

export interface TerminalViewProps {
  session: SshWorkspaceSession
  visible: boolean
  preferences: TerminalPreferences
  confirmMultilinePaste: boolean
  multilinePasteConfirmation?: string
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
  const controllerRef = useRef<TerminalController | null>(null)
  const propsRef = useRef(props)
  const frameRef = useRef<number | undefined>(undefined)
  const fitHiddenRef = useRef(false)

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
      cursorBlink: propsRef.current.preferences.cursorBlink,
      cursorStyle: propsRef.current.preferences.cursorStyle,
      disableStdin: propsRef.current.session.state !== "connected",
      fontFamily: terminalFontFamily(propsRef.current.preferences.fontFamily),
      fontSize: propsRef.current.preferences.fontSize,
      lineHeight: 1.25,
      scrollback: propsRef.current.preferences.scrollback,
      bellStyle: propsRef.current.preferences.terminalBell ? "sound" : "none",
      theme: readRockerTerminalTheme(container)
    } as TerminalOptionsWithBell)
    const terminalOptions = terminal.options as TerminalRuntimeOptions
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(container)
    const searchController = new TerminalSearchController(props.session.id, createTerminalSearchAdapter(terminal))

    const controller = new TerminalController(
      props.session.id,
      {
        write: (bytes, done) => terminal.write(bytes, done),
        focus: () => terminal.focus(),
        dispose: () => terminal.dispose(),
        setDisableStdin: (disabled) => { terminal.options.disableStdin = disabled },
        setPreferences: (preferences) => {
          terminalOptions.fontFamily = terminalFontFamily(preferences.fontFamily)
          terminalOptions.fontSize = preferences.fontSize
          terminalOptions.scrollback = preferences.scrollback
          terminalOptions.cursorStyle = preferences.cursorStyle
          terminalOptions.cursorBlink = preferences.cursorBlink
          terminalOptions.bellStyle = preferences.terminalBell ? "sound" : "none"
        }
      },
      {
        fit: () => fitAddon.fit(),
        dimensions: () => {
          const dimensions = fitAddon.proposeDimensions()
          return dimensions ? { cols: dimensions.cols, rows: dimensions.rows } : undefined
        }
      },
      {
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
      paste: async () => {
        const text = await navigator.clipboard?.readText()
        if (!text) return
        sendPastedText(text, propsRef.current.confirmMultilinePaste, propsRef.current.multilinePasteConfirmation, (data) => controller.sendInput(data))
      },
      selectAll: () => terminal.selectAll(),
      clear: () => terminal.clear(),
      focus: () => controller.focus()
    }
    propsRef.current.onCommandSurface?.(props.session.id, commandSurface)

    const dataDisposable = terminal.onData((data) => controller.sendInput(data))
    terminal.attachCustomKeyEventHandler((event) => {
      if (isCopyShortcut(event, terminal)) {
        event.preventDefault()
        const selection = terminal.getSelection()
        if (selection) void navigator.clipboard?.writeText(selection).catch(() => undefined)
        return false
      }
      if (!isInterruptKey(event, terminal)) return true
      event.preventDefault()
      controller.sendInput("\u0003")
      return false
    })
    const observer = typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(() => scheduleFit())
    observer?.observe(container)
    scheduleFit(true)

    return () => {
      observer?.disconnect()
      directoryHandler?.dispose()
      dataDisposable.dispose()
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
  }, [props.session.id, scheduleFit])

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
    sendPastedText(text, propsRef.current.confirmMultilinePaste, propsRef.current.multilinePasteConfirmation, (data) => controllerRef.current?.sendInput(data))
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget || !isInterruptKey(event.nativeEvent, terminalRef.current)) return
    event.preventDefault()
    controllerRef.current?.sendInput("\u0003")
  }

  return (
    <div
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
        props.onContextMenu?.(event.nativeEvent)
      }}
      onKeyDown={handleKeyDown}
      onPasteCapture={handlePaste}
      ref={containerRef}
      style={props.visible ? undefined : hiddenSurfaceStyle}
      tabIndex={0}
    />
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

function sendPastedText(text: string, confirmMultilinePaste: boolean, confirmation: string | undefined, sendInput: (data: string) => void): void {
  if (!text) return
  if (text.includes("\n") && confirmMultilinePaste) {
    const message = confirmation ?? "Paste multiple lines into the terminal?"
    if (!window.confirm(message)) return
  }
  sendInput(text)
}

function isInterruptKey(event: globalThis.KeyboardEvent, terminal: Pick<Terminal, "hasSelection"> | null): boolean {
  return event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === "c" && !terminal?.hasSelection()
}
