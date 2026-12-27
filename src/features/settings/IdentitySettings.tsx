import { useEffect, useState } from 'react'
import { FolderOpen, KeyRound, Pencil, Plus, Trash2 } from 'lucide-react'
import type { IdentityLibrary, IdentitySummary } from '../../../electron/ipc/bridge-contract'
import { useI18n } from '../../i18n'

interface Props {
  library: IdentityLibrary
  chooseFile(): Promise<string | undefined>
}

interface Draft {
  id?: string
  label: string
  file: string
  path?: string
  passphrase: string
}

export function IdentitySettings({ library, chooseFile }: Props) {
  const zh = useI18n().locale === 'zh-CN'
  const [keys, setKeys] = useState<IdentitySummary[]>([])
  const [draft, edit] = useState<Draft>()
  const [removing, ask] = useState<string>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const duplicate = draft && keys.some(key => key.id !== draft.id &&
    key.label.normalize('NFKC').toLowerCase() === draft.label.trim().normalize('NFKC').toLowerCase())

  useEffect(() => {
    let active = true
    library.list().then(items => { if (active) setKeys(items) }, () => { if (active) setError(true) })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [library])

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError(false)
    try {
      await action()
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  async function reload() {
    edit(undefined)
    ask(undefined)
    setKeys(await library.list())
  }

  return <section className="identity-settings" aria-busy={busy}>
    {error && <p role="alert">{zh ? '操作失败，请检查密钥文件、口令与凭据保护状态。' : 'Check the key file, passphrase and credential protection.'}</p>}
    {draft ? <form onSubmit={event => {
      event.preventDefault()
      if (busy || duplicate || !draft.label.trim() || !draft.file) return
      void perform(async () => {
        await library.save({ id: draft.id, label: draft.label.trim(), path: draft.path, passphrase: draft.passphrase || undefined })
        await reload()
      })
    }}>
      <h3>{draft.id ? (zh ? '编辑凭证' : 'Edit credential') : (zh ? '添加密钥' : 'Add key')}</h3>
      <label className="field">{zh ? '名称' : 'Name'}
        <input autoFocus required maxLength={50} disabled={busy} value={draft.label} onChange={e => edit({ ...draft, label: e.target.value })}/>
      </label>
      {duplicate && <p role="alert">{zh ? '名称已存在' : 'Name already used'}</p>}
      <label className="field">{zh ? '私钥文件' : 'Private key'}
        <button type="button" className="secondary-command" disabled={busy || !!draft.id} onClick={() => void perform(async () => {
          const path = await chooseFile()
          if (path) edit({ ...draft, path, file: path.split(/[\\/]/).pop() ?? '', passphrase: '' })
        })}><FolderOpen size={16}/>{draft.file || (zh ? '选择文件' : 'Choose file')}</button>
      </label>
      <label className="field">{zh ? '密钥口令' : 'Passphrase'}
        <input type="password" autoComplete="new-password" disabled={busy} value={draft.passphrase}
          placeholder={draft.id ? (zh ? '留空保留原口令' : 'Leave blank to keep current passphrase') : (zh ? '可选' : 'Optional')}
          onChange={e => edit({ ...draft, passphrase: e.target.value })}/>
      </label>
      <div className="identity-actions">
        <button type="button" className="secondary-command" disabled={busy} onClick={() => { edit(undefined); setError(false) }}>{zh ? '取消' : 'Cancel'}</button>
        <button className="primary-command" disabled={busy || duplicate || !draft.label.trim() || !draft.file}>{zh ? '保存凭证' : 'Save credential'}</button>
      </div>
    </form> : <>
      <div className="identity-title"><h3>{zh ? '密钥' : 'Keys'}</h3>
        <button className="primary-command" disabled={busy} onClick={() => { ask(undefined); edit({ label: '', file: '', passphrase: '' }) }}>
          <Plus size={16}/>{zh ? '添加密钥' : 'Add key'}
        </button>
      </div>
      <p>{zh ? '在多台主机间复用同一把密钥。移除凭证不会删除本地文件。' : 'Reuse keys across hosts. Removing a credential keeps its local file.'}</p>
      {keys.map(key => <div key={key.id} className="identity-row">
        <KeyRound size={18}/>
        <div className="identity-info"><strong>{key.label}</strong><p>{key.type} · {key.file}</p></div>
        <small title={key.hosts.join(', ')}>{key.hosts.length ? key.hosts.length + (zh ? ' 台主机' : ' hosts') : (zh ? '未使用' : 'Unused')}</small>
        <button className="icon-button" disabled={busy} aria-label={(zh ? '编辑 ' : 'Edit ') + key.label} onClick={() => {
          ask(undefined)
          edit({ id: key.id, label: key.label, file: key.file, passphrase: '' })
        }}><Pencil size={16}/></button>
        <button className="icon-button" disabled={busy} aria-label={(zh ? '移除 ' : 'Remove ') + key.label} onClick={() => ask(key.id)}><Trash2 size={16}/></button>
        {removing === key.id && <div role="status" className="identity-actions">
          <span>{key.hosts.length ? (zh ? '请先解除关联 ' : 'Unlink first ') + key.hosts.join(', ') : (zh ? '从凭证列表移除此密钥？' : 'Remove this credential?')}</span>
          <button className="secondary-command" disabled={busy} onClick={() => ask(undefined)}>{zh ? '返回' : 'Back'}</button>
          {!key.hosts.length && <button className="secondary-command" disabled={busy} onClick={() => void perform(async () => {
            await library.remove(key.id)
            await reload()
          })}>{zh ? '确认移除' : 'Remove'}</button>}
        </div>}
      </div>)}
    </>}
  </section>
}
