import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { Terminal } from '@xterm/xterm'
import { TerminalDialog } from '../../components/TerminalDialog'
import { translate, type Locale } from '../../i18n'

interface PasteRequest { text: string; epoch: number }

export function useTerminalPaste(ref: RefObject<Terminal | null>, sessionId: string, generation: number,
  ready: boolean, activeId: string | undefined, locale: Locale, resetting: RefObject<boolean>) {
  const epoch = useRef(0)
  const enabled = useRef(false)
  const [pending, setPending] = useState<PasteRequest>()
  useLayoutEffect(() => {
    enabled.current = ready
    const cancel = () => { epoch.current++; setPending(undefined) }
    cancel()
    window.addEventListener('blur', cancel)
    return () => {
      enabled.current = false
      epoch.current++
      window.removeEventListener('blur', cancel)
    }
  }, [sessionId, generation, ready, activeId])

  const submit = useCallback((request: PasteRequest, confirmed = false) => {
    const terminal = ref.current
    if (!enabled.current || resetting.current || !terminal || request.epoch !== epoch.current || !request.text) return
    // A clipboard escape sequence can terminate the bracketed block early.
    const bracketed = terminal.modes?.bracketedPasteMode && !terminal.options.ignoreBracketedPasteMode
    if (!confirmed && ((!bracketed && /[\r\n]/.test(request.text)) || /[\x1b\x9b]/.test(request.text))) {
      setPending(request)
      return
    }
    terminal.paste(request.text)
    terminal.focus()
  }, [ref, resetting])

  const paste = useCallback(async (text?: string) => {
    if (!enabled.current) return
    const token = ++epoch.current
    try {
      const value = text ?? await navigator.clipboard?.readText()
      if (value) submit({text:value, epoch:token})
    } catch { /* Clipboard permissions can be denied. Never retry against a later session. */ }
  }, [submit])
  const trailing = pending && /[\r\n]$/.test(pending.text)
  const dialog = pending && <TerminalDialog title={translate(locale,'terminal.pasteRisk')}
    cancel={translate(locale,'terminal.pasteCancel')} accept={translate(locale,'terminal.pasteAnyway')} warning
    onCancel={() => setPending(undefined)} onAccept={() => { setPending(undefined); submit(pending, true) }}>
    <p>{translate(locale,'terminal.pasteExplanation')}</p>
    <pre>{pending.text.replace(/\r\n?/g,'\n').replace(/[\x1b\x9b]/g,'␛').replace(/\n$/,'')}{trailing && ' ↵'}</pre>
    {trailing && <small>{translate(locale,'terminal.trailingNewline')}</small>}
  </TerminalDialog>
  return { paste, dialog }
}
