import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import './terminal-dialog.css'

export function TerminalDialog({ title, children, cancel, accept, onCancel, onAccept, warning, disabled }: {
  title: string; children: ReactNode; cancel: string; accept: string
  onCancel(): void; onAccept(): void; warning?: boolean; disabled?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    const element = dialog.current!
    if (element.showModal) element.showModal()
    else element.open = true
    cancelButton.current?.focus()
    return () => element.close?.()
  }, [])
  return <dialog ref={dialog} className="terminal-dialog" aria-labelledby={id}
    onCancel={event => { event.preventDefault(); onCancel() }}
    onKeyDown={event => {
      event.stopPropagation()
      if (event.key === 'Escape') { event.preventDefault(); onCancel() }
    }}>
    <h2 id={id}>{title}</h2>{children}
    <footer><button ref={cancelButton} onClick={onCancel}>{cancel}</button>
      <button className={warning ? 'caution' : 'accept'} disabled={disabled} onClick={onAccept}>{accept}</button></footer>
  </dialog>
}
