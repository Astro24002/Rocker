import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { useI18n } from "../../i18n"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"

export function useSettingsWindow(bridge: RockerBridge) {
  const { locale, t } = useI18n()
  const child = useRef<Window | null>(null)
  const [target, setTarget] = useState<HTMLElement>()
  const [showTrust, setShowTrust] = useState(false)
  const [blocked, setBlocked] = useState(false)

  const open = useCallback((destination: "settings" | "trust") => {
    if (bridge.app.openSettings) {
      void bridge.app.openSettings(destination).then(() => setBlocked(false), () => setBlocked(true))
      return
    }
    // Browser preview has no Electron window manager; share its in-memory data.
    if (child.current && !child.current.closed) {
      if (destination === "trust") setShowTrust(true)
      child.current.focus()
      return
    }
    const popup = window.open("about:blank", "rocker-settings", "popup,width=900,height=720")
    setBlocked(!popup)
    if (!popup) return
    child.current = popup
    const doc = popup.document
    for (const element of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
      const copy = doc.importNode(element, true)
      if (element instanceof HTMLLinkElement) copy.setAttribute("href", element.href)
      doc.head.append(copy)
    }
    popup.addEventListener("pagehide", () => {
      if (child.current !== popup) return
      child.current = null
      setTarget(undefined)
    }, { once: true })
    setShowTrust(destination === "trust")
    setTarget(doc.body)
    popup.focus()
  }, [bridge])

  useEffect(() => {
    if (!target) return
    target.ownerDocument.title = `${t("settings.title")} — Rocker`
    target.ownerDocument.documentElement.lang = locale
  }, [target, locale, t])

  useEffect(() => {
    const close = () => {
      const popup = child.current
      child.current = null
      if (popup && !popup.closed) popup.close()
    }
    window.addEventListener("pagehide", close)
    return () => {
      window.removeEventListener("pagehide", close)
      close()
    }
  }, [])

  const render = (content: ReactNode, theme: string) => target && createPortal(
    <main className="app-shell settings-window" data-theme={theme} data-ui-style="modern-professional">
      {content}
    </main>, target)

  return { open, render, showTrust, setShowTrust, blocked, visible: Boolean(target) }
}
