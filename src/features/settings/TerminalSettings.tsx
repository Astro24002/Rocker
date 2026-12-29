import { useEffect, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, Minus, Plus } from 'lucide-react'
import type { AppSettings } from '../../app/types'
import { useI18n } from '../../i18n'
import { TerminalDialog } from '../../components/TerminalDialog'
import { bundledTerminalFonts, keywordColors, platformScript, terminalDefaults, terminalFontSizeRange, terminalTypes } from '../../shared/terminal-settings'
import { hasSystemFont, isBundledFont, loadBundledFont, systemFontCandidates, terminalFontFamily } from '../terminal/terminal-font'
import './terminal-settings.css'

interface Props {
  settings: AppSettings
  disabled: boolean
  appearanceDisabled?: boolean
  onUpdate(patch: Partial<AppSettings>): void
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return <section className="term-card"><h2>{title}</h2>{children}</section>
}

function Toggle({ title, checked, change, disabled, heading }: {
  title: string; checked: boolean; change(value: boolean): void; disabled: boolean; heading?: boolean
}) {
  const row = <label className="term-row term-toggle"><span>{title}</span>
    <input type="checkbox" disabled={disabled} checked={checked} onChange={event => change(event.target.checked)} />
  </label>
  return heading ? <h2>{row}</h2> : row
}

function Choice<T extends string | number>({ title, value, change, disabled, options, labels }: {
  title: string; value: T; change(value: T): void; disabled: boolean; options: readonly T[]; labels?: string[]
}) {
  const field = <div className="term-choice">
    <select aria-label={title} disabled={disabled} value={value} onChange={event => {
      const selected = options[event.target.selectedIndex]
      if (!disabled && selected !== undefined) change(selected)
    }}>{options.map((option, i) => <option key={option} value={option}>{labels?.[i] ?? option}</option>)}</select>
    <ChevronDown aria-hidden size={16}/>
  </div>
  return <div className="term-row"><span>{title}</span>{field}</div>
}

function NumberInput({ value, title, disabled, min, max, change, seconds }: {
  value: number; title: string; disabled: boolean; min: number; max: number; change(value: number): void; seconds?: boolean
}) {
  const {t} = useI18n()
  const [draft, setDraft] = useState<string>()
  const [initial, setInitial] = useState(value)
  const field = <div className="term-number"><input type="number" min={min} max={max} aria-label={title}
    disabled={disabled} value={draft ?? value} onFocus={() => setInitial(value)}
    onChange={event => {
      if (disabled) return
      const text = event.target.value
      const n = Number(text)
      if (!text || n < min || !Number.isInteger(n)) { setDraft(text); return }
      setDraft(undefined)
      change(Math.min(max, n))
    }} onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setDraft(undefined)
        if (initial !== value) change(initial)
      } else if (event.key === 'Enter') event.currentTarget.blur()
    }} onBlur={() => {
      if (draft !== undefined && !disabled) change(Math.min(max, Math.max(min, Math.round(Number(draft)))))
      setDraft(undefined)
    }}/>{seconds && <span>{t('settings.unitSeconds')}</span>}</div>
  return seconds ? <div className="term-row"><span>{title}</span>{field}</div> : field
}

const punctuation = Array.from({ length: 94 }, (_, i) => String.fromCharCode(i + 33)).filter(c => !/[a-z0-9]/i.test(c)).join('')
const scrollback = [1000, 5000, 10000, 25000, 50000] as const

function FontCard({ settings, disabled, onUpdate }: Props) {
  const {t} = useI18n()
  const {terminalFont: font, terminalFontSize: size} = settings
  const { min, max } = terminalFontSizeRange
  const [available, setAvailable] = useState<string[]>([])
  const [missing, setMissing] = useState<string>()
  useEffect(() => {
    let active = true
    void Promise.all(systemFontCandidates.map(hasSystemFont)).then(results => {
      if (active) setAvailable(systemFontCandidates.filter((_, i) => results[i]))
    })
    return () => { active = false }
  }, [])
  useEffect(() => {
    let active = true
    const check = isBundledFont(font) ? loadBundledFont(font) : hasSystemFont(font)
    void check.then(ok => { if (active) setMissing(ok ? undefined : font) })
    return () => { active = false }
  }, [font])
  const local = new Set([...available, 'monospace'])
  if (!isBundledFont(font)) local.add(font)
  const updateSize = (terminalFontSize: number) => onUpdate({ terminalFontSize })
  return <Card title={t('settings.terminalFont')}>
    <div className="term-font-controls">
      <div className="term-choice">
        <select aria-label={t('settings.terminalFont')} disabled={disabled} value={font} onChange={event => {
          if (!disabled && event.target.value) onUpdate({ terminalFont: event.target.value })
        }}>
          <optgroup label={t('settings.fontBuiltIn')}>
            {bundledTerminalFonts.map(name => <option key={name} value={name}>{name.slice('Rocker '.length)} · {t('settings.fontBuiltIn')}</option>)}
          </optgroup>
          <optgroup label={t('settings.fontSystem')}>
            {Array.from(local, name => <option key={name} value={name}>{name === 'monospace' ? t('settings.fontSystemDefault') : name}</option>)}
          </optgroup>
        </select>
        <ChevronDown aria-hidden size={16}/>
      </div>
      <span>{t('settings.fontSize')}</span>
      <button aria-label={t('settings.smaller')} disabled={disabled || size <= min} onClick={() => updateSize(size - 1)}><Minus size={17}/></button>
      <NumberInput title={t('settings.fontSize')} value={size} change={updateSize} min={min} max={max} disabled={disabled}/>
      <button aria-label={t('settings.larger')} disabled={disabled || size >= max} onClick={() => updateSize(size + 1)}><Plus size={17}/></button>
    </div>
    <div className="term-sample" style={{fontFamily:missing === font ? 'monospace' : terminalFontFamily(font), fontSize:size}}>
      <div><b>rock@G11</b>:<em>~/rocker</em>$ ssh root@192.0.2.11 -p 27001</div>
      <div>ABCDEFGHIJKLMNOPQRSTUVWXYZ{'  '}abcdefghijklmnopqrstuvwxyz</div>
      <div>0123456789{'  '}<span>0O  1lI|  2Z  5S  8B  rn m</span></div>
      <div>{punctuation}</div>
      <div>中文终端，文件路径：/home/用户/文档  <em>← ↑ ↓ →  ├── └──</em></div>
    </div>
    {missing === font && <small role="status">{font} · {t('settings.fontFallback')}</small>}
  </Card>
}

function ColorEditor({ title, current, index, apply, cancel }: {
  title: string; current: string; index: number; apply(color: string): void; cancel(): void
}) {
  const {t} = useI18n()
  const [hex, setHex] = useState(current)
  const valid = /^#[0-9a-f]{6}$/i.test(hex)
  const color = valid ? hex : current
  return <TerminalDialog title={title} cancel={t('terminal.pasteCancel')} accept={t('settings.applyColor')}
    onCancel={cancel} disabled={!valid} onAccept={() => apply(color)}>
    <pre style={{ color }}>{index === 5 ? '192.0.2.11   02:00:5e:10:00:01' : title}</pre>
    <div className="term-palette">{keywordColors.map(c => <button key={c} style={{background:c}} aria-label={c}
      aria-pressed={c === color.toLowerCase()} onClick={() => setHex(c)}>{c === color.toLowerCase() && <Check size={18}/>}</button>)}</div>
    <div className="term-edit-color">
      <input aria-label={t('settings.customColor')} type="color" value={color} onChange={event => setHex(event.target.value)}/>
      <input aria-label={t('settings.hexColor')} aria-invalid={!valid} value={hex} maxLength={7} onChange={event => setHex(event.target.value)}/>
      <button onClick={() => setHex(keywordColors[index])}>{t('settings.resetColor')}</button>
    </div>
    {!valid && <p role="alert">{t('settings.invalidColor')}</p>}
  </TerminalDialog>
}

export function TerminalSettingsPanel({ settings, disabled, appearanceDisabled = disabled, onUpdate }: Props) {
  const {t} = useI18n()
  const [manual, setManual] = useState(false)
  const [color, edit] = useState<number>()
  const [expanded, expand] = useState(false)
  const labels = ['Error', 'Warning', 'OK', 'Info', 'Debug', t('settings.address')]
  const colors = settings.keywordColors ?? keywordColors
  return <div className="term-prefs">
    <Card title={t('settings.terminalTitle')}>
      <Toggle title={t('settings.selectCopy')} checked={settings.copyOnSelect !== false} disabled={disabled}
        change={value => value ? onUpdate({copyOnSelect:true}) : setManual(true)}/>
      <Toggle title={t('settings.terminalBell')} checked={settings.terminalBell} disabled={appearanceDisabled} change={terminalBell => onUpdate({terminalBell})}/>
      <Toggle title={t('settings.brightBold')} checked={settings.brightBold !== false} disabled={disabled} change={brightBold => onUpdate({brightBold})}/>
      <Choice title={t('settings.terminalType')} options={terminalTypes} value={settings.terminalType ?? terminalDefaults.terminalType}
        disabled={disabled} change={terminalType => onUpdate({terminalType})}/>
    </Card>
    <FontCard settings={settings} disabled={appearanceDisabled} onUpdate={onUpdate}/>
    <section className="term-card">
      <Toggle heading title={t('settings.highlight')} checked={settings.highlightKeywords !== false} change={highlightKeywords => onUpdate({highlightKeywords})} disabled={disabled}/>
      {labels.map((label,i) => <div className="term-row" key={label}><span>{label}</span>
        <button className="term-paint" aria-label={`${label} ${colors[i]}`} aria-haspopup="dialog" disabled={disabled || settings.highlightKeywords === false}
          onClick={() => edit(i)} style={{backgroundColor:colors[i]}}/></div>)}
    </section>
    <Card title={t('settings.osTitle')}>
      <p>{t('settings.osHint')}</p>
      <Toggle title={t('settings.detectOs')} checked={settings.detectHostOs !== false} change={detectHostOs => onUpdate({detectHostOs})} disabled={disabled}/>
      <button className="term-script" aria-expanded={expanded} onClick={() => expand(!expanded)}>{t('settings.detectScript')}<ChevronRight size={18}/></button>
      {expanded && <pre>{platformScript}</pre>}
    </Card>
    <Card title={t('settings.buffer')}>
      <Choice title={t('settings.scrollback')} value={settings.scrollback} options={scrollback} labels={scrollback.map(n => n.toLocaleString('en-US'))}
        disabled={appearanceDisabled} change={scrollback => onUpdate({scrollback})}/>
    </Card>
    {manual && <TerminalDialog title={t('settings.manualTitle')} cancel={t('terminal.pasteCancel')} accept={t('settings.manualConfirm')}
      onCancel={() => setManual(false)} disabled={disabled} onAccept={() => { setManual(false); onUpdate({copyOnSelect:false}) }}>
      <p>{t('settings.manualHint')}</p></TerminalDialog>}
    {color !== undefined && !disabled && <ColorEditor title={labels[color]} current={colors[color]} index={color} cancel={() => edit(undefined)}
      apply={hex => { onUpdate({keywordColors:colors.map((c,i) => i === color ? hex : c)}); edit(undefined) }}/>}
  </div>
}

export function ConnectionSettingsPanel({settings, disabled, onUpdate}: Props) {
  const {t} = useI18n()
  return <div className="term-prefs">
    <Card title={t('settings.connectionTitle')}>
      <NumberInput seconds title={t('settings.connectionTimeout')} min={5} max={120} disabled={disabled} value={settings.connectionTimeout} change={connectionTimeout => onUpdate({connectionTimeout})}/>
      <Toggle title={t('settings.autoReconnect')} checked={settings.autoReconnect} disabled={disabled} change={autoReconnect => onUpdate({autoReconnect})}/>
      <Choice title={t('settings.reconnectMode')} options={['limited','continuous'] as const} labels={[t('settings.reconnectLimited'),t('settings.reconnectContinuous')]}
        value={settings.reconnectMode} disabled={disabled || !settings.autoReconnect} change={reconnectMode => onUpdate({reconnectMode})}/>
      <Choice title={t('settings.defaultBindAddress')} options={['127.0.0.1','::1','0.0.0.0'] as const} value={settings.bindAddress} disabled={disabled} change={bindAddress => onUpdate({bindAddress})}/>
    </Card>
    <Card title={t('settings.keepalive')}>
      <p>{t('settings.keepaliveHint')}</p>
      <NumberInput seconds title={t('settings.interval')} min={0} max={3600} disabled={disabled} value={settings.keepaliveSeconds ?? 15} change={keepaliveSeconds => onUpdate({keepaliveSeconds})}/>
    </Card>
  </div>
}
