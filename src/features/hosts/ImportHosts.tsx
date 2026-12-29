import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, ChevronDown, Copy, FileCode2, FileSpreadsheet, FolderOpen, Import, KeyRound, LockKeyhole, PencilLine, Undo2, X } from 'lucide-react'
import type { BootstrapHostProfile, RockerBridge } from '../../../electron/ipc/bridge-contract'
import { useI18n } from '../../i18n'
import { reviewImport, type HostEdit, type HostPreview, type ImportField, type ImportProblem, type ReviewedRow } from '../../shared/host-import'
import './import-hosts.css'

type Api = Pick<RockerBridge['hosts'], 'previewImport' | 'chooseImportKey' | 'commitImport' | 'cancelImport'>
interface Props { api: Api; onClose(): void; onImported(hosts: BootstrapHostProfile[]): void }
const fields: ImportField[] = ['name', 'host', 'port', 'username']
const methods = ['password', 'privateKey', 'agent'] as const
const filters = ['all', 'ok', 'dup', 'bad'] as const
type Filter = typeof filters[number]

function useLabels() {
  const { locale } = useI18n()
  const t = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  const problems: Record<ImportProblem, string> = {
    name: t('名称无效', 'Invalid name'), host: t('地址无效', 'Invalid address'),
    port: t('端口需为 1–65535', 'Port: 1–65535'), username: t('用户名无效', 'Invalid user'),
    key: t('请重新选择私钥', 'Choose a key file'), columns: t('列数不符', 'Column count'),
    protocol: t('非 SSH 协议', 'Not SSH'), length: t('备注或凭据过长', 'Note or credential too long'),
    route: t('请先修复跳板', 'Fix jump host first')
  }
  return { t, locale, problems,
    field: { name: t('主机名', 'Name'), host: t('地址', 'Address'), port: t('端口', 'Port'), username: t('用户名', 'User') },
    method: { agent: 'Agent', password: t('密码', 'Password'), privateKey: t('私钥', 'Key') },
    filter: { all: t('全部', 'All'), ok: t('可导入', 'Ready'), dup: t('重名', 'Duplicates'), bad: t('异常', 'Invalid') },
    line: (n: number) => t(`第 ${n} 行`, `Line ${n}`) }
}

function Modal({ children, close, small, busy }: { children: ReactNode; close(): void; small?: boolean; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  const { locale } = useI18n()
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className={`host-import${small ? ' small' : ''}`} lang={locale} aria-busy={busy}
    aria-labelledby={small ? 'host-import-ask' : 'host-import-title'} onKeyDown={e => e.stopPropagation()} onCancel={e => {
      e.preventDefault(); e.stopPropagation()
      if (!busy) close()
    }}>{children}</dialog>
}

type Change = (row: ReviewedRow, patch: Partial<HostEdit>) => void

function editable({ index, name, host, port, username, authMethod, keyToken }: ReviewedRow): HostEdit {
  return { index, name, host, port, username, authMethod, keyToken }
}

export function ImportHosts({ api, onClose, onImported }: Props) {
  const { t, line } = useLabels()
  const [data, setData] = useState<HostPreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    if (data) void api.cancelImport(data.token).catch(() => undefined)
    onClose()
  }
  async function pick() {
    setBusy(true); setError('')
    try {
      const file = await api.previewImport()
      if (file) setData(file)
    } catch (err) {
      const match = /SSH config (\w+) at line (\d+)/.exec(String(err))
      const errors: Record<string, string> = {
        header: t('表头需包含 Label 和 Hostname/IP，且列名不能重复。', 'Include Label and Hostname/IP and remove duplicate headers.'),
        quotes: t('请检查引号和转义。', 'Check quotes and escaped quotes.'),
        encoding: t('请另存为 UTF-8。', 'Save the file as UTF-8.'),
        count: t('请提供 1–256 台主机。', 'Choose a file with 1–256 hosts.'),
        size: t('文件不能超过 2 MiB，主机不能超过 256 台。', 'Limit the file to 2 MiB and 256 hosts.')
      }
      setError(match ? `${line(+match[2])} · ${errors[match[1]] ?? t('请检查 OpenSSH 配置', 'Check OpenSSH settings') + ` (${match[1]})`}`
        : t('无法读取文件，请重新选择。', 'Could not read the file. Choose another file.'))
    } finally { setBusy(false) }
  }
  async function commit(selected: ReviewedRow[], includeCredentials: boolean) {
    if (!data || busy) return
    setBusy(true); setError('')
    try {
      const hosts = await api.commitImport({ token: data.token, selected: selected.map(editable), includeCredentials })
      onImported(hosts); onClose()
    } catch {
      setError(t('未能导入。请核对凭据保护状态，或重新选择文件以刷新预览。', 'Import failed. Check credential protection or choose the file again to refresh the preview.'))
    } finally { setBusy(false) }
  }
  return <Modal close={close} busy={busy}>
    <header><h1 id="host-import-title"><Import />{t('导入主机', 'Import Hosts')}</h1>
      <button className="cross" disabled={busy} aria-label={t('关闭', 'Close')} onClick={close}><X /></button></header>
    {!data ? <div className="choose">
      <p>{t('选择一个 OpenSSH 配置、CSV 或 TSV 文件，将自动识别格式。', 'Choose one OpenSSH config, CSV or TSV file. Rocker detects the format.')}</p>
      <div className="source"><FolderOpen size={32} /><button className="go" disabled={busy} onClick={pick}>{t('选择文件', 'Choose file')}</button>
        <small>{t('UTF-8 · 最多 2 MiB，256 台主机', 'UTF-8 · Up to 2 MiB and 256 hosts')}</small></div>
      {error && <p role="alert">{error}</p>}
    </div> : <Preview key={data.token} data={data} api={api} pick={pick} commit={commit} close={close} busy={busy} error={error} />}
  </Modal>
}

interface PreviewProps {
  data: HostPreview; api: Api; busy: boolean; error: string
  pick(): void; close(): void; commit(selected: ReviewedRow[], includeCredentials: boolean): void
}

function Preview({ data, api, busy, error, pick, close, commit }: PreviewProps) {
  const labels = useLabels()
  const { t } = labels
  const [rows, setRows] = useState(() => reviewImport(data.rows, data.existingNames))
  const [filter, select] = useState<Filter>('all')
  const [skipped, skip] = useState<number[]>([])
  const [allow, permit] = useState(false)
  const [question, ask] = useState<'replace' | 'credentials'>()
  const [showMap, map] = useState(false)
  const [auth, editAuth] = useState<ReviewedRow>()
  const [undo, remember] = useState<ReviewedRow[]>()
  const [notice, announce] = useState('')
  const list = useRef<HTMLDivElement>(null), all = useRef<HTMLInputElement>(null)
  const ready = rows.filter(row => row.status === 'ok')
  const selected = ready.filter(row => !skipped.includes(row.index))
  const secrets = selected.filter(row => row.secret).length
  const visible = rows.filter(row => filter === 'all' || row.status === filter)
  const duplicates = rows.filter(row => row.status === 'dup')
  useLayoutEffect(() => {
    if (all.current) all.current.indeterminate = selected.length > 0 && selected.length < ready.length
  }, [selected.length, ready.length, filter])

  function apply(next: ReviewedRow[], message = '', restore?: ReviewedRow[]) {
    const fixed = next.filter(r => r.status === 'ok' && rows[r.index].status !== 'ok')
    const enabled = new Set(fixed.flatMap(r => [r.index, ...r.via]))
    skip(skipped.filter(i => !enabled.has(i)))
    permit(false); setRows(next); remember(restore)
    announce(message || (fixed.length ? t('已修正并勾选', 'Fixed and selected') : t('已更新预览', 'Preview updated')))
    if (filter !== 'all' && !next.some(r => r.status === filter)) select('all')
  }
  const change: Change = (row, patch) => {
    const next = rows.map(r => r.index === row.index ? { ...editable(r), ...patch } : editable(r))
    apply(reviewImport(next.map((value, i) => ({ ...data.rows[i], ...value })), data.existingNames,
      ready.filter(r => r.index !== row.index).map(r => r.index)))
  }
  function rename(one?: ReviewedRow) {
    const next = rows.map((row, i) => ({ ...data.rows[i], ...editable(row),
      name: row.suggestion && (!one || one === row) ? row.suggestion : row.name }))
    const n = one ? 1 : duplicates.length
    apply(reviewImport(next, data.existingNames), t(`已重命名 ${n} 台主机`, `${n} renamed`), rows)
  }
  function toggle(row: ReviewedRow, checked: boolean) {
    const next = new Set(skipped)
    if (checked) [row.index, ...row.via].forEach(i => next.delete(i))
    else for (const r of ready) if (r === row || r.via.includes(row.index)) next.add(r.index)
    skip([...next]); permit(false)
  }
  const Icon = data.type === 'OpenSSH' ? FileCode2 : FileSpreadsheet
  const replace = question === 'replace'
  return <fieldset disabled={busy}>
    <div className="file"><Icon /><strong title={data.name}>{data.name}</strong><b>{data.type}</b>
      <button onClick={() => notice || skipped.length || allow ? ask('replace') : pick()}>{t('更换文件', 'Change file')}</button></div>
    <div className="filters">{filters.map(k => <button key={k} aria-pressed={filter === k}
      onClick={() => { select(k); if (list.current) list.current.scrollTop = 0 }}>{labels.filter[k]}
      <strong>{rows.filter(r => k === 'all' || r.status === k).length}</strong></button>)}
      <button className="explain" aria-expanded={showMap} onClick={() => map(!showMap)}>{t('字段说明', 'Fields')} <ChevronDown size={15} /></button></div>
    {showMap && <div className="mapping">{data.type === 'OpenSSH'
      ? t('Host → 名称，HostName → 地址，User → 用户名，IdentityFile → 私钥。勾选主机时同时勾选所需跳板。', 'Host → Name, HostName → Address, User → Username, IdentityFile → Key. Selecting a host includes its required jumps.')
      : t('Label → 名称，Hostname/IP → 地址，Username → 用户名，Port → 端口（默认 22），Notes → 备注，KeyPath → 私钥路径。仅接受 SSH，忽略 Groups、Tags。', 'Label → Name, Hostname/IP → Address, Username → User, Port defaults to 22. Keep Notes and KeyPath. Only SSH is accepted. Skip Groups and Tags.')}</div>}
    {data.skipsAddKeysToAgent && <div className="mapping">{t('不会导入 AddKeysToAgent 设置。', 'AddKeysToAgent will not be imported.')}</div>}
    <div className="fixbar">
      {error ? <span role="alert">{error}</span> : <span role="status">{notice || t('点击单元格编辑，回车保存，Esc 取消。', 'Click a cell to edit. Enter saves, Esc cancels.')}</span>}
      {undo && <button onClick={() => apply(undo, t('已撤销重命名', 'Rename undone'))}><Undo2 size={15} />{t('撤销', 'Undo')}</button>}
      {!!duplicates.length && <button className="rename" onClick={() => rename()}><PencilLine size={16} />{t('自动重命名全部重名主机', 'Rename all duplicates')} ({duplicates.length})</button>}
    </div>
    <div className="grid" ref={list}>
      <table><thead><tr><th>{(filter === 'ok' || filter === 'all') &&
        <input type="checkbox" ref={all} aria-label={t('全选可导入主机', 'Select all ready hosts')}
          disabled={!ready.length} checked={!!ready.length && selected.length === ready.length}
          onChange={e => { skip(e.target.checked ? [] : ready.map(r => r.index)); permit(false) }} />}</th>
        {fields.map(field => <th key={field}>{labels.field[field]}</th>)}<th>{t('认证', 'Sign-in')}</th><th>{t('状态', 'Status')}</th>
      </tr></thead><tbody>{visible.map(row => {
        const valid = row.status === 'ok'
        const State = valid ? CheckCircle2 : row.errors.length ? AlertCircle : Copy
        const via = row.via.map(i => rows[i].name).join(' → ')
        return <tr key={row.index} className={row.status}>
          <td><input type="checkbox" aria-label={row.name || labels.line(row.line)} disabled={!valid}
            checked={valid && !skipped.includes(row.index)} onChange={e => toggle(row, e.target.checked)} /></td>
          {fields.map(field => <Cell key={field} row={row} field={field} change={change} />)}
          <td data-label={t('认证', 'Sign-in')}><button className="auth-switch" disabled={!!row.blocked || (row.interactive === 'only' && !row.errors.includes('key'))}
            aria-invalid={row.errors.includes('key')} onClick={() => editAuth(row)}>
            {row.interactive === 'only' ? 'Interactive' : labels.method[row.authMethod]}
            {row.secret && <LockKeyhole size={13} aria-label={t('含凭据', 'Credentials present')} />}<ChevronDown size={13} /></button></td>
          <td><span id={`import-status-${row.index}`}><State size={15} />{valid
            ? row.name !== row.sourceName ? t('已改名', 'Renamed') : labels.filter.ok
            : `${labels.line(row.line)} · ${row.errors.length ? labels.problems[row.errors[0]] : t('重名', 'Duplicate')}`}</span>
            {row.suggestion && <button className="suggest" title={row.suggestion} onClick={() => rename(row)}>{t('改为 ', 'Use ')}{row.suggestion}</button>}
            {row.interactive === 'after-primary' && <span>+ MFA</span>}
            {via && <span className="route" title={via}>{t('经 ', 'via ')}{via}</span>}
          </td>
        </tr>
      })}</tbody></table>
      {!visible.length && <p className="none">{t('没有此类记录', 'No matching rows')}</p>}
    </div>
    <footer><div className="decision">
      {data.type !== 'OpenSSH' && <label><input type="checkbox" disabled={!secrets} checked={allow} onChange={e => permit(e.target.checked)} />
        {t('同时导入密码和密钥口令', 'Include passwords and passphrases')} ({secrets})</label>}
      <small>{t('仅添加所选主机，不覆盖、不连接。', 'Only add selected hosts. No overwrites or connections.')}</small>
    </div><div className="buttons"><button onClick={close}>{t('取消', 'Cancel')}</button>
      <button className="go" disabled={!selected.length} onClick={() => allow && secrets ? ask('credentials') : commit(selected, false)}>
        {busy ? t('处理中…', 'Working…') : t(`导入 ${selected.length} 台主机`, `Import ${selected.length} ${selected.length === 1 ? 'host' : 'hosts'}`)}</button>
    </div></footer>
    {auth && <Auth row={auth} choose={() => api.chooseImportKey(data.token)} change={change} close={() => editAuth(undefined)} />}
    {question && <Modal small close={() => ask(undefined)}>
      <h2 id="host-import-ask">{replace ? <FolderOpen /> : <KeyRound />}{replace ? t('更换文件？', 'Change file?') : t('同时导入登录凭据？', 'Include login credentials?')}</h2>
      <p>{replace ? t('选择新文件将放弃当前修改，不会合并两个文件。', 'Choosing a new file discards these edits. The files will not be merged.')
        : t(`所选主机中有 ${secrets} 台包含密码或密钥口令。仅在信任文件来源时继续。`, `Credentials are present for ${secrets} selected hosts. Continue only if you trust this file.`)}</p>
      <div className="buttons"><button onClick={() => ask(undefined)}>{t('取消', 'Cancel')}</button>
        <button className="go" onClick={() => { ask(undefined); if (replace) pick(); else commit(selected, true) }}>
          {replace ? t('更换文件', 'Change file') : t('确认导入', 'Confirm import')}</button></div>
    </Modal>}
  </fieldset>
}
function Cell({ row, field, change }: { row: ReviewedRow; field: ImportField; change: Change }) {
  const labels = useLabels()
  const [draft, write] = useState<string>()
  const cancel = useRef(false)
  const value = row[field]
  const issue = row.errors.includes(field) ? labels.problems[field] : field === 'name' && row.status === 'dup' ? labels.filter.dup : ''
  return <td data-label={labels.field[field]}>{row.blocked ? <span title={value}>{value || '—'}</span> :
    <input className="cell" aria-label={`${labels.field[field]} · ${labels.line(row.line)}`} title={issue || value}
      aria-invalid={!!issue} aria-describedby={issue ? `import-status-${row.index}` : undefined}
      autoComplete="off" spellCheck={false} placeholder={labels.t('点击填写', 'Enter value')} inputMode={field === 'port' ? 'numeric' : 'text'}
      value={draft ?? value} onFocus={e => { cancel.current = false; e.target.select() }} onChange={e => write(e.target.value)}
      onBlur={() => {
        if (!cancel.current && draft !== undefined && draft.trim() !== value) change(row, { [field]: draft.trim() })
        write(undefined)
      }} onKeyDown={e => {
        if (e.nativeEvent.isComposing || (e.key !== 'Escape' && e.key !== 'Enter')) return
        e.preventDefault(); e.stopPropagation()
        cancel.current = e.key === 'Escape'
        e.currentTarget.blur()
      }} />}</td>
}

function Auth({ row, choose, change, close }: { row: ReviewedRow; choose: () => ReturnType<Api['chooseImportKey']>; change: Change; close(): void }) {
  const { method, t } = useLabels()
  const [auth, setAuth] = useState(row.authMethod)
  const [key, setKey] = useState<{ token: string; file: string }>()
  const [error, setError] = useState(false)
  const keyToken = key?.token ?? row.keyToken
  return <Modal small close={close}>
    <h2 id="host-import-ask"><KeyRound />{t('修改认证方式', 'Edit sign-in')}</h2>
    <div className="auth-options">{methods.filter(m => m !== 'agent' || row.agentAllowed).map(m =>
      <button key={m} aria-pressed={auth === m} onClick={() => setAuth(m)}>{method[m]}</button>)}</div>
    {auth === 'privateKey' && <>
      <button onClick={async () => {
        try { const file = await choose(); if (file) setKey(file); setError(false) } catch { setError(true) }
      }}><FolderOpen size={16} />{t('选择私钥文件', 'Choose key file')}</button>
      <small className="key-file">{key?.file ?? (keyToken || row.keyAvailable ? t('已选择私钥', 'Key selected') : t('未选择可用的私钥', 'No available key'))}</small>
      {error && <p role="alert">{t('请选择可用的本地文件。', 'Choose an available local file.')}</p>}
    </>}
    <div className="buttons"><button onClick={close}>{t('取消', 'Cancel')}</button>
      <button className="go" disabled={auth === 'privateKey' && !row.keyAvailable && !keyToken}
        onClick={() => { change(row, { authMethod: auth, keyToken: auth === 'privateKey' ? keyToken : undefined }); close() }}>{t('应用', 'Apply')}</button></div>
  </Modal>
}
