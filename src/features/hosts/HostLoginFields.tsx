import { Check, Eye, EyeOff, KeyRound } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { IdentityLibrary, IdentitySummary } from '../../../electron/ipc/bridge-contract'
import { useI18n } from '../../i18n'

interface PasswordProps {
  library?: IdentityLibrary
  hostId?: string
  value: string
  onChange(value: string): void
  required?: boolean
  autoFocus?: boolean
  saving: boolean
}

export function HostPassword({ library, hostId, value, onChange, required, autoFocus, saving }: PasswordProps) {
  const { t, locale } = useI18n()
  const zh = locale === 'zh-CN'
  const [stored, setStored] = useState(false)
  const [visible, setVisible] = useState(false)
  const [revealed, setRevealed] = useState('')
  const [error, setError] = useState(false)
  const generation = useRef(0)
  const hide = () => {
    generation.current++
    setVisible(false)
    setRevealed('')
  }
  useEffect(() => {
    let active = true
    if (library && hostId) library.hasPassword(hostId).then(saved => {
      if (active) setStored(saved)
    }, () => { if (active) setError(true) })
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', hide)
    return () => {
      active = false
      generation.current++
      window.removeEventListener('blur', hide)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [library, hostId])
  useEffect(() => {
    if (saving) hide()
  }, [saving])
  useEffect(() => {
    if (!visible) return
    const timeout = window.setTimeout(hide, 10_000)
    return () => window.clearTimeout(timeout)
  }, [visible])

  async function toggle() {
    if (visible) return hide()
    setError(false)
    if (value) return setVisible(true)
    if (!stored || !library || !hostId) return
    const request = ++generation.current
    try {
      const result = await library.revealPassword(hostId)
      if (request !== generation.current) return
      if (!result) return setError(true)
      setRevealed(result)
      setVisible(true)
    } catch {
      if (request === generation.current) setError(true)
    }
  }

  return <div className="field field-wide">
    <label htmlFor="host-password">{t('hosts.editor.password')}</label>
    <div className="host-password">
      <input id="host-password" required={required} autoFocus={autoFocus} autoComplete="new-password" spellCheck={false}
        type={visible ? 'text' : 'password'} value={revealed || value}
        placeholder={stored ? '••••••••' : (zh ? '未保存密码' : 'No saved password')}
        onFocus={event => { if (revealed) event.currentTarget.select() }}
        onChange={event => {
          generation.current++
          setRevealed('')
          setError(false)
          onChange(event.target.value)
        }}/>
      <button type="button" className="icon-button" disabled={!stored && !value} aria-pressed={visible}
        aria-label={visible ? (zh ? '隐藏密码' : 'Hide password') : (zh ? '显示密码' : 'Show password')}
        onClick={() => void toggle()}>{visible ? <EyeOff size={17}/> : <Eye size={17}/>}</button>
    </div>
    {error && <small role="status">{zh ? '无法读取已保存的密码' : 'Could not read the saved password.'}</small>}
  </div>
}

interface KeyProps {
  library?: IdentityLibrary
  keyId?: string
  retained: boolean
  path: string
  onSelect(id: string | undefined): void
  onLocal(): void
  disabled: boolean
}

export function HostKeyField({ library, keyId, retained, path, onSelect, onLocal, disabled }: KeyProps) {
  const { locale, t } = useI18n()
  const zh = locale === 'zh-CN'
  const [keys, setKeys] = useState<IdentitySummary[]>([])
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const selected = keys.find(key => key.id === keyId)
  const hasKey = !!keyId || retained || !!path.trim()
  const name = selected?.label ?? (path.split(/[\\/]/).pop() || (hasKey ? t('hosts.editor.savedKey') : (zh ? '推荐使用密钥登录' : 'Key recommended')))
  const hint = zh ? '优先使用此密钥登录，改用密码前会询问你。' : 'Tries this key first. Asks before using your password.'
  useEffect(() => {
    if (!library || (!open && !keyId)) return
    let active = true
    setLoading(true)
    setError(false)
    library.list().then(items => { if (active) setKeys(items) }, () => { if (active) setError(true) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [library, open, keyId])

  const choose = (id?: string) => {
    dialog.current?.close()
    onSelect(id)
  }
  return <div className="field field-wide key-field">
    <div className="key-heading">
      <span id="key-label">{zh ? '密钥' : 'Keys'}</span>
      {hasKey && <small id="key-hint" className="key-hint" title={hint}>
        <span className="key-hint-full">{hint}</span>
        <span className="key-hint-compact">{zh ? '密钥优先，改用密码前询问。' : 'Key first. Ask to use password.'}</span>
      </small>}
    </div>
    <div className="key-setting" role="group" aria-labelledby="key-label" aria-describedby={hasKey ? 'key-hint' : undefined}>
      <div className="key-value" data-chosen={hasKey} aria-live="polite">
        <KeyRound size={16}/><span id="key" title={name}>{name}</span>{selected && <small>{selected.type}</small>}
      </div>
      <button type="button" className="secondary-command key-trigger" disabled={disabled} aria-haspopup="dialog" onClick={() => {
        setOpen(true)
        dialog.current?.showModal()
      }}>{hasKey ? (zh ? '更换密钥' : 'Change key') : (zh ? '设置密钥' : 'Set a key')}</button>
    </div>
    <dialog ref={dialog} className="key-picker" aria-labelledby="key-picker-title" onKeyDown={e => e.stopPropagation()} onClose={() => setOpen(false)}>
      <h3 id="key-picker-title">{zh ? '选择一个密钥' : 'Choose a key'}</h3>
      {loading ? <p>{zh ? '正在加载…' : 'Loading…'}</p> : error ? <p role="status">{zh ? '无法读取密钥' : 'Could not load keys.'}</p> :
        keys.length ? <ul className="key-options">{keys.map(key => <li key={key.id}>
          <button type="button" className="key-option" aria-pressed={keyId === key.id} onClick={() => choose(key.id)}>
            <KeyRound size={16}/><span>{key.label}</span><small>{key.type}</small>{keyId === key.id && <Check size={16}/>}
          </button>
        </li>)}</ul> : <p className="key-empty">{zh ? '尚未配置密钥。可在设置的「凭证」中添加。' : 'No configured keys. Add one in Settings → Credentials.'}</p>}
      <footer>
        <button type="button" className="quiet" onClick={() => { dialog.current?.close(); onLocal() }}>{zh ? '从本地文件选择…' : 'Choose local file…'}</button>
        {hasKey && <button type="button" className="quiet" onClick={() => choose()}>{zh ? '移除密钥' : 'Clear key'}</button>}
        <button type="button" className="secondary-command key-cancel" onClick={() => dialog.current?.close()}>{zh ? '取消' : 'Cancel'}</button>
      </footer>
    </dialog>
  </div>
}
