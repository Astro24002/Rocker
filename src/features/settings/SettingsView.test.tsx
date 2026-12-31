import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AppSettings } from "../../app/types"
import { I18nProvider } from "../../i18n"
import { SettingsView } from "./SettingsView"

const settings: AppSettings = {
  locale: "en",
  sidebarWidth: 220,
  terminalFont: "JetBrains Mono",
  terminalFontSize: 13,
  connectionTimeout: 15,
  autoReconnect: true,
  reconnectMode: "limited",
  restorePreviousWorkspace: true,
  confirmMultilinePaste: true,
  bindAddress: "127.0.0.1",
  scrollback: 10000,
  cursorStyle: "bar",
  cursorBlink: true,
  terminalBell: true
}

describe("SettingsView", () => {
  afterEach(() => localStorage.clear())

  it("switches tabs with the keyboard and shows only the selected panel", () => {
    render(<I18nProvider><SettingsView locale="en" settings={settings} onLocaleChange={vi.fn()} onUpdate={vi.fn()} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)
    const general = screen.getByRole("tab", { name: "General" })
    const theme = screen.getByRole('combobox', {name:'Theme'})
    expect(theme).toBeEnabled()
    expect(Array.from(theme.querySelectorAll('option'), item => item.value)).toEqual(['forest'])
    expect(general).toHaveAttribute("aria-selected", "true")
    fireEvent.keyDown(general, { key: "ArrowRight" })
    expect(screen.getByRole("tab", { name: "Terminal" })).toHaveFocus()
    expect(screen.getByRole("tabpanel", { name: "Terminal" })).toBeVisible()
    expect(screen.queryByRole("combobox", { name: "Theme" })).not.toBeInTheDocument()
  })

  it.each(['Consolas', 'Fira Code', 'Rocker IBM Plex Mono'])('selects only bundled families for legacy %s without rewriting preferences', (legacy) => {
    const onUpdate = vi.fn()
    render(<I18nProvider><SettingsView locale="en" settings={{ ...settings, terminalFont: legacy }} onLocaleChange={vi.fn()} onUpdate={onUpdate}
      onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)
    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }))
    const field = screen.getByRole('combobox', { name: 'Terminal font' })
    const names = ['JetBrains Mono', 'Cascadia Mono', 'Fira Code', 'Source Code Pro', 'IBM Plex Mono']
    expect(Array.from(field.querySelectorAll('option'), option => option.textContent)).toEqual(names)
    expect(field.querySelector('optgroup')).toBeNull()
    expect(field).toHaveValue(legacy === 'Consolas' ? 'Rocker JetBrains Mono' : legacy === 'Fira Code' ? 'Rocker Fira Code' : legacy)
    expect(onUpdate).not.toHaveBeenCalled()
    for (const name of names) {
      const terminalFont = 'Rocker ' + name
      fireEvent.change(field, { target: { value: terminalFont } })
      expect(onUpdate).toHaveBeenLastCalledWith({ terminalFont })
    }
  })

  it.each([12, 18])('enforces terminal size bounds at %ipx without adding a line height control', size => {
    const onUpdate = vi.fn()
    render(<I18nProvider><SettingsView locale="en" settings={{ ...settings, terminalFontSize: size }}
      onLocaleChange={vi.fn()} onUpdate={onUpdate} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)
    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }))
    const input = screen.getByRole('spinbutton', { name: 'Font size' })
    expect(input).toHaveAttribute('min', '12')
    expect(input).toHaveAttribute('max', '18')
    expect(screen.queryByLabelText(/line height/i)).not.toBeInTheDocument()
    const smaller = screen.getByRole('button', { name: 'Decrease font size' })
    const larger = screen.getByRole('button', { name: 'Increase font size' })
    expect(size === 12 ? smaller : larger).toBeDisabled()
    fireEvent.click(size === 12 ? larger : smaller)
    expect(onUpdate).toHaveBeenCalledWith({ terminalFontSize: size === 12 ? 13 : 17 })
    fireEvent.change(input, { target: { value: size === 12 ? '24' : '10' } })
    fireEvent.blur(input)
    expect(onUpdate).toHaveBeenLastCalledWith({ terminalFontSize: size === 12 ? 18 : 12 })
  })

  it("keeps diagnostics available while disabling setting mutations", () => {
    const onUpdate = vi.fn()
    const onLocaleChange = vi.fn()
    const onExportDiagnostics = vi.fn(async () => ({ canceled: true }))
    render(<I18nProvider><SettingsView
      locale="en"
      settings={settings}
      disabled
      onLocaleChange={onLocaleChange}
      onUpdate={onUpdate}
      onExportDiagnostics={onExportDiagnostics}
    /></I18nProvider>)

    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    expect(screen.getByRole("combobox", { name: "Terminal font" })).toBeDisabled()
    fireEvent.click(screen.getByRole("tab", { name: "Connection" }))
    expect(screen.getByRole("checkbox", { name: "Automatic reconnect" })).toBeDisabled()
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    fireEvent.change(screen.getByRole("combobox", { name: "Terminal font" }), { target: { value: "Rocker Fira Code" } })
    fireEvent.click(screen.getByRole("tab", { name: "General" }))
    fireEvent.click(screen.getByRole("button", { name: "简体中文" }))
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onLocaleChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }))
    fireEvent.click(screen.getByRole("button", { name: "Export diagnostics" }))
    expect(onExportDiagnostics).toHaveBeenCalledTimes(1)
  })

  it("exposes the active language as a pressed segmented control", () => {
    render(<I18nProvider><SettingsView locale="en" settings={settings} onLocaleChange={vi.fn()} onUpdate={vi.fn()} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    fireEvent.click(screen.getByRole("tab", { name: "General" }))
    expect(screen.getByRole("button", { name: "English" })).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(screen.getByRole("tab", { name: "General" }))
    expect(screen.getByRole("button", { name: "简体中文" })).toHaveAttribute("aria-pressed", "false")
  })

  it("confirms manual copy separately from reconnect and restoration", () => {
    const onUpdate = vi.fn()
    render(<I18nProvider><SettingsView locale="en" settings={settings} onLocaleChange={vi.fn()} onUpdate={onUpdate} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    fireEvent.click(screen.getByRole("tab", { name: "Connection" }))
    fireEvent.change(screen.getByRole("combobox", { name: "Reconnect mode" }), { target: { value: "continuous" } })
    fireEvent.click(screen.getByRole("tab", { name: "General" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "Restore previous window" }))
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    const copy = screen.getByRole('checkbox', { name:/Select text to copy/ })
    expect(copy).toBeChecked()
    fireEvent.click(copy)
    expect(screen.getByRole('button', {name:'Cancel'})).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('dialog'), {key:'Escape'})
    expect(copy).toBeChecked()
    expect(onUpdate).toHaveBeenCalledTimes(2)
    fireEvent.click(copy)
    fireEvent.click(screen.getByRole('button',{name:'Use manual copy'}))

    expect(onUpdate).toHaveBeenCalledWith({ reconnectMode: "continuous" })
    expect(onUpdate).toHaveBeenCalledWith({ restorePreviousWorkspace: false })
    expect(onUpdate).toHaveBeenCalledWith({ copyOnSelect: false })
    expect(screen.queryByText("Port recommendations")).not.toBeInTheDocument()
  })

  it("exposes bounded terminal appearance controls and emits typed updates", () => {
    const onUpdate = vi.fn()
    render(<I18nProvider><SettingsView locale="en" settings={settings} onLocaleChange={vi.fn()} onUpdate={onUpdate} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    const scrollback = screen.getByRole("combobox", { name: "Scrollback lines" })
    expect([...scrollback.querySelectorAll("option")].map((option) => option.value)).toEqual(["1000", "5000", "10000", "25000", "50000"])
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    expect(screen.queryByLabelText(/Cursor style|Cursor blink/)).toBeNull()
    const sample = document.querySelector('.term-sample')!.textContent!
    for (let n=32; n<=126; n++) expect(sample).toContain(String.fromCharCode(n))

    fireEvent.change(scrollback, { target: { value: "50000" } })
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    fireEvent.change(screen.getByRole("combobox", { name: "Terminal emulation type" }), { target: { value: "vt100" } })
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "Use bright colors for bold text" }))
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "Terminal bell" }))

    expect(onUpdate).toHaveBeenNthCalledWith(1, { scrollback: 50000 })
    expect(onUpdate).toHaveBeenNthCalledWith(2, { terminalType: 'vt100' })
    expect(onUpdate).toHaveBeenNthCalledWith(3, { brightBold: false })
    expect(onUpdate).toHaveBeenNthCalledWith(4, { terminalBell: false })
  })

  it('only commits valid applied colors, and exposes the script without running it', () => {
    const onUpdate = vi.fn()
    render(<I18nProvider><SettingsView locale="en" settings={settings} onLocaleChange={vi.fn()} onUpdate={onUpdate} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)
    fireEvent.click(screen.getByRole('tab',{name:'Terminal'}))
    fireEvent.click(screen.getByRole('button',{name:'View detection script'}))
    expect(screen.getByText(/cat \/etc\/os-release/)).toBeVisible()
    fireEvent.click(screen.getByRole('button',{name:/Error #/}))
    const hex = screen.getByLabelText('Hex color')
    fireEvent.change(hex,{target:{value:'#abc'}})
    expect(screen.getByText('Apply')).toBeDisabled()
    fireEvent.click(screen.getByText('Reset'))
    expect(hex).toHaveValue('#ff7775')
    expect(onUpdate).not.toHaveBeenCalled()
    fireEvent.change(hex,{target:{value:'#778899'}})
    fireEvent.click(screen.getByText('Apply'))
    expect(onUpdate).toHaveBeenCalledWith({keywordColors:['#778899','#f6ca59','#9ed56b','#65adff','#a598ff','#ee85b9']})
  })

  it("localizes native setting option labels with the active language", () => {
    localStorage.setItem("rocker.locale", "zh-CN")
    render(<I18nProvider><SettingsView locale="zh-CN" settings={settings} onLocaleChange={vi.fn()} onUpdate={vi.fn()} onExportDiagnostics={vi.fn(async () => ({ canceled: true }))} /></I18nProvider>)

    fireEvent.click(screen.getByRole("tab", { name: "连接" }))
    expect(screen.getByRole('spinbutton', {name:'连接超时'})).toHaveValue(15)
    expect(screen.getAllByText('秒')).toHaveLength(2)
  })

  it("exports diagnostics through the bridge and disables the command while pending", async () => {
    let resolveExport: ((result: { canceled: boolean; path?: string }) => void) | undefined
    const onExportDiagnostics = vi.fn(() => new Promise<{ canceled: boolean; path?: string }>((resolve) => {
      resolveExport = resolve
    }))
    render(<I18nProvider><SettingsView
      locale="en"
      settings={settings}
      onLocaleChange={vi.fn()}
      onUpdate={vi.fn()}
      onExportDiagnostics={onExportDiagnostics}
    /></I18nProvider>)

    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }))
    const button = screen.getByRole("button", { name: "Export diagnostics" })
    fireEvent.click(button)
    expect(button).toBeDisabled()
    resolveExport?.({ canceled: false, path: "/tmp/rocker-diagnostics.json" })

    await waitFor(() => expect(screen.getByText("Diagnostics exported to /tmp/rocker-diagnostics.json")).toBeInTheDocument())
    expect(button).not.toBeDisabled()
  })

  it("reports cancelled and failed exports without exposing log contents", async () => {
    const onExportDiagnostics = vi.fn()
      .mockResolvedValueOnce({ canceled: true })
      .mockRejectedValueOnce(new Error("private key should never reach the renderer"))
    const view = () => <I18nProvider><SettingsView
      locale="en"
      settings={settings}
      onLocaleChange={vi.fn()}
      onUpdate={vi.fn()}
      onExportDiagnostics={onExportDiagnostics}
    /></I18nProvider>

    const { unmount } = render(view())
    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }))
    fireEvent.click(screen.getByRole("button", { name: "Export diagnostics" }))
    await waitFor(() => expect(screen.getByText("Diagnostics export cancelled.")).toBeInTheDocument())
    unmount()

    render(view())
    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }))
    fireEvent.click(screen.getByRole("button", { name: "Export diagnostics" }))
    await waitFor(() => expect(screen.getByText("Diagnostics export failed. Try again.")).toBeInTheDocument())
    expect(screen.queryByText(/private key/i)).not.toBeInTheDocument()
  })
})
