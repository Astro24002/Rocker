import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { BootstrapHostProfile, HostSaveProfile } from "../../../electron/ipc/bridge-contract"
import type { HostProfile } from "../../app/types"
import { I18nProvider } from "../../i18n"
import { HostEditor } from "./HostEditor"

const baseProfile: HostProfile = {
  id: "host-a",
  name: "G11",
  host: "g11.example.test",
  port: 22,
  username: "root",
  authMethod: "password",
  group: "Personal",
  favorite: false,
  notes: ""
}

function chooseLocal() {
  fireEvent.click(screen.getByRole('button', { name: 'Set a key' }))
  fireEvent.click(screen.getByRole('button', { name: 'Choose local file…' }))
}

describe("HostEditor", () => {
  it('discards delayed reveals and masks a visible saved password after ten seconds', async ({ onTestFinished }) => {
    let respond!: (value: string) => void
    const library = {
      list: vi.fn(), hasPassword: async () => true, save: vi.fn(), remove: vi.fn(),
      revealPassword: () => new Promise<string>(resolve => { respond = resolve })
    }
    render(<I18nProvider><HostEditor open profile={baseProfile} hosts={[]} identities={library} onClose={vi.fn()} onSave={vi.fn()} onChooseIdentityFile={vi.fn()}/></I18nProvider>)
    const input = await screen.findByPlaceholderText('••••••••')
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const show = screen.getByRole('button', { name: 'Show password' })
    fireEvent.click(show)
    fireEvent.blur(window)
    await act(async () => respond('late'))
    expect(input).toHaveValue('')
    fireEvent.click(show)
    await act(async () => respond('visible'))
    expect(input).toHaveValue('visible')
    act(() => vi.advanceTimersByTime(10000))
    expect(input).toHaveValue('')
  })
  it('reveals on demand, hides on blur and never submits the mask or a revealed password', async () => {
    const save = vi.fn()
    const library = {
      list: async () => [{ id: 'team', label: 'Team', type: 'RSA', file: 'id_rsa', hosts: [] }],
      hasPassword: vi.fn(async () => true), revealPassword: vi.fn(async () => 'fixture'), save: vi.fn(), remove: vi.fn()
    }
    render(<I18nProvider><HostEditor open profile={baseProfile} hosts={[]} identities={library} onClose={vi.fn()} onSave={save} onChooseIdentityFile={vi.fn()}/></I18nProvider>)
    const input = await screen.findByPlaceholderText('••••••••')
    expect(input).toHaveValue('')
    expect(library.revealPassword).not.toHaveBeenCalled()
    const show = () => fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    show()
    await waitFor(() => expect(input).toHaveValue('fixture'))
    fireEvent.blur(window)
    expect(input).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'Set a key' }))
    fireEvent.click(await screen.findByRole('button', { name: /Team/ }))
    show()
    await waitFor(() => expect(input).toHaveValue('fixture'))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ keyId: 'team', authMethod: 'privateKey' }), {})
    expect(save.mock.calls[0][0]).not.toHaveProperty('identityFile')
  })
  it('prefills a pasted target, keeps changes local and restores an escaped rename', () => {
    const save = vi.fn()
    renderEditor(undefined, save, [baseProfile])
    expect(screen.queryByLabelText('Jump host 1')).toBeNull()
    const address = screen.getByLabelText('Address')
    fireEvent.paste(address, { clipboardData:{ getData:() => 'ssh dev@node.example -p 2222' } })
    fireEvent.change(screen.getByLabelText('Initial directory'), { target:{value:'/srv/work'} })
    fireEvent.click(screen.getByRole('button',{name:'Rename host'}))
    fireEvent.change(screen.getByLabelText('Label'),{target:{value:'discard'}})
    fireEvent.keyDown(screen.getByLabelText('Label'),{key:'Escape'})
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button',{name:'Save Host'}))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({name:'node.example',username:'dev',port:2222,initialDirectory:'/srv/work'}),{})
  })
  it("keeps identity above SSH and secondary settings collapsed without losing values", () => {
    const onSave = vi.fn()
    const profile = { ...baseProfile, platform: "ubuntu", port: 2222, notes: "Build", themeColor: "ocean" } as const
    render(<I18nProvider><HostEditor open profile={profile} hosts={[profile]} themeOverride="forest" onClose={vi.fn()} onSave={onSave} onChooseIdentityFile={vi.fn()} /></I18nProvider>)
    const ssh = screen.getByRole("region", { name: "SSH connection" })
    fireEvent.click(screen.getByRole('button',{name:'Rename host'}))
    expect(ssh).not.toContainElement(screen.getByLabelText("Label"))
    expect(ssh).toContainElement(screen.getByLabelText("Address"))
    expect(within(ssh).getByRole("spinbutton", { name: /Port/ })).toHaveValue(2222)
    expect(within(ssh).getByLabelText("Username")).toHaveValue("root")
    expect(screen.getByLabelText("Host theme")).toHaveValue("forest")
    expect(Array.from(screen.getByLabelText('Host theme').querySelectorAll('option'), item => item.value)).toEqual(['', 'forest'])
    fireEvent.change(screen.getByLabelText("Charset"), { target: { value: "gb18030" } })
    expect(screen.queryByLabelText('Notes')).toBeNull()
    fireEvent.click(screen.getByRole('button',{name:'Favorite Host'}))
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      favorite:true, platform: "ubuntu", port: 2222, notes: "Build", themeColor: "ocean", charset: "gb18030"
    }), {})
  })

  it("preserves downstream jumps and does not submit an unused password in interactive-only mode", () => {
    const onSave = vi.fn()
    const hops = ["first", "second", "replacement"].map(id => ({ ...baseProfile, id, name: id }))
    renderEditor({ ...baseProfile, ssh: { version: 1, jumpHostIds: ["first", "second"] } }, onSave, hops)
    fireEvent.change(screen.getByLabelText("Jump host 1"), { target: { value: "replacement" } })
    expect(screen.getByLabelText("Jump host 2")).toHaveValue("second")
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "unused" } })
    fireEvent.change(screen.getByLabelText("Keyboard-interactive"), { target: { value: "only" } })
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      ssh: { version: 1, jumpHostIds: ["replacement", "second"], interactive: "only" }
    }), {})
  })
  it("saves a changed workspace theme only when the host is submitted", async () => {
    const onSave = vi.fn()
    render(<I18nProvider><HostEditor open profile={baseProfile} hosts={[baseProfile]} themeOverride="forest" onClose={vi.fn()} onSave={onSave} onChooseIdentityFile={vi.fn(async () => undefined)} /></I18nProvider>)
    fireEvent.change(screen.getByLabelText("Host theme"), { target: { value: "" } })
    expect(onSave).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: "host-a" }), {}, ""))
  })
  it("starts with SSH fields and UTF-8 defaults", () => {
    renderEditor()

    expect(screen.getByRole("heading", { name: "Add Host" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button',{name:'Rename host'}))
    expect(screen.getByLabelText("Label")).toHaveValue("")
    expect(screen.getByLabelText("Address")).toHaveValue("")
    expect(screen.getByLabelText("Charset")).toHaveValue("utf-8")
    expect(screen.queryByLabelText("Theme color")).toBeNull()
    expect(screen.queryByLabelText("Keyboard-interactive")).toBeNull()
    expect(screen.getByRole("spinbutton", { name: "Port (default 22)" })).toHaveValue(22)
    expect(screen.getByLabelText("Password")).toBeEnabled()
    expect(screen.queryByLabelText('Private key path')).toBeNull()
    expect(screen.getByRole('button', { name: 'Set a key' })).toBeEnabled()
    expect(screen.queryByLabelText("Passphrase")).not.toBeInTheDocument()
    expect(screen.queryByRole("checkbox", { name: "Public key login" })).not.toBeInTheDocument()
    expect(screen.queryByLabelText("Agent source")).not.toBeInTheDocument()
    expect(screen.queryByText("MOSH")).not.toBeInTheDocument()
    expect(screen.queryByText("Telnet")).not.toBeInTheDocument()
  })

  it("offers only password and private key file for a new Host in Chinese", ({ onTestFinished }) => {
    localStorage.setItem("rocker.locale", "zh-CN")
    onTestFinished(() => localStorage.removeItem("rocker.locale"))
    renderEditor()
    expect(screen.getByLabelText("密码")).toBeEnabled()
    expect(screen.queryByLabelText("SSH Agent")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '设置密钥' }))
    fireEvent.click(screen.getByRole('button', { name: '从本地文件选择…' }))
    fireEvent.change(screen.getByLabelText("私钥路径"), { target: { value: "/keys/deploy" } })
    expect(screen.getByRole("button", { name: "选择文件" })).toBeEnabled()
    expect(screen.getByLabelText("私钥口令")).not.toBeRequired()
  })

  it("allows empty optional values while public-key login stays disabled", () => {
    const onSave = vi.fn()
    renderEditor(undefined, onSave)
    fillRequiredIdentity()

    fireEvent.click(screen.getByRole("button", { name: "Save Host" }))

    const saved = onSave.mock.calls[0]?.[0] as HostSaveProfile
    expect(saved).toMatchObject({ publicKeyEnabled: false, charset: "utf-8", themeColor: "rocker" })
    expect(saved).not.toHaveProperty("identityFile")
  })

  it("drops retired metadata when editing a legacy Host record", () => {
    const onSave = vi.fn()
    const legacyProfile = { ...baseProfile, snippetsEnabled: true, snippetCollection: "Deployment" }
    renderEditor(legacyProfile, onSave)

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))

    expect(screen.queryByRole("checkbox", { name: "Snippets" })).not.toBeInTheDocument()
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("snippetsEnabled")
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("snippetCollection")
  })

  it("blocks a duplicate local Host name regardless of case or surrounding spaces", () => {
    const onSave = vi.fn()
    renderEditor(undefined, onSave, [baseProfile])
    fillRequiredIdentity()
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "  g11  " } })

    fireEvent.click(screen.getByRole("button", { name: "Save Host" }))

    expect(screen.getByRole("alert")).toHaveTextContent("A Host with this name already exists on this device")
    expect(screen.getByRole("textbox", { name: "Label" })).toHaveAttribute("aria-invalid", "true")
    expect(onSave).not.toHaveBeenCalled()
  })

  it("allows an existing Host to retain its own unique name", () => {
    const onSave = vi.fn()
    renderEditor(baseProfile, onSave, [baseProfile])

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: "host-a", name: "G11" }), expect.anything())
  })

  it("does not expose or write retired organization metadata", () => {
    const onSave = vi.fn()
    renderEditor({ ...baseProfile, environment: "production", tags: ["core"] }, onSave)
    fillRequiredIdentity()

    expect(screen.queryByLabelText("Parent group")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("Environment")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("Tags")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))

    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("group")
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("environment")
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("tags")
  })

  it("prefers a supplied key and keeps its passphrase separate from the password", () => {
    const onSave = vi.fn()
    renderEditor(undefined, onSave)

    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "unused" } })
    chooseLocal()
    const key = screen.getByLabelText("Private key path")
    expect(key).not.toBeRequired()

    fillRequiredIdentity()
    fireEvent.change(key, { target: { value: "/keys/id_ed25519" } })
    expect(screen.getByLabelText("Password")).toHaveValue('unused')
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "fixture" } })
    fireEvent.click(screen.getByRole("button", { name: "Save Host" }))

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      authMethod: "privateKey",
      publicKeyEnabled: true,
      identityFile: "/keys/id_ed25519",
      charset: "utf-8",
      themeColor: "rocker"
    }), { passphrase: "fixture", password: 'unused' })
  })

  it("fills and saves the private-key path selected from the native file picker", async () => {
    const onSave = vi.fn()
    const onChooseIdentityFile = vi.fn().mockResolvedValue("/keys/id_ed25519")
    renderEditor(undefined, onSave, [], onChooseIdentityFile)

    chooseLocal()
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }))
    const keyPath = screen.getByLabelText("Private key path")
    await waitFor(() => expect(keyPath).toHaveValue("/keys/id_ed25519"))
    fillRequiredIdentity()
    fireEvent.click(screen.getByRole("button", { name: "Save Host" }))

    expect(onChooseIdentityFile).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      authMethod: "privateKey",
      publicKeyEnabled: true,
      identityFile: "/keys/id_ed25519"
    }), expect.anything())
  })

  it("keeps a manually entered private-key path when the native picker is cancelled", async () => {
    const onChooseIdentityFile = vi.fn().mockResolvedValue(undefined)
    renderEditor(undefined, vi.fn(), [], onChooseIdentityFile)

    chooseLocal()
    const keyPath = screen.getByLabelText("Private key path")
    fireEvent.change(keyPath, { target: { value: "/keys/manual_ed25519" } })
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }))

    await waitFor(() => expect(screen.getByRole("button", { name: "Choose file" })).toBeEnabled())
    expect(keyPath).toHaveValue("/keys/manual_ed25519")
    expect(onChooseIdentityFile).toHaveBeenCalledOnce()
  })

  it("ignores a late file selection after switching hosts", async () => {
    let finish!: (path: string) => void
    const picker = new Promise<string>(resolve => { finish = resolve })
    const editor = (id: string) => <I18nProvider>
      <HostEditor open profile={{ ...baseProfile, id }} hosts={[]} onClose={vi.fn()} onSave={vi.fn()} onChooseIdentityFile={() => picker} />
    </I18nProvider>
    const { rerender } = render(editor("first"))
    chooseLocal()
    fireEvent.click(screen.getByRole("button", { name: "Choose file" }))
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled()
    rerender(editor("second"))
    await act(async () => { finish("/keys/first") })
    expect(screen.queryByLabelText("Private key path")).toBeNull()
    expect(screen.getByLabelText("Password")).toBeEnabled()
  })

  it("announces native picker errors and associates them with the picker button", async () => {
    const onChooseIdentityFile = vi.fn().mockRejectedValue(new Error("dialog unavailable"))
    renderEditor(undefined, vi.fn(), [], onChooseIdentityFile)
    chooseLocal()

    fireEvent.click(screen.getByRole("button", { name: "Choose file" }))

    const error = await screen.findByText("Could not open the file picker. Try again.")
    expect(error).toHaveAttribute("role", "status")
    expect(screen.getByRole("button", { name: "Choose file" })).toHaveAttribute("aria-describedby", "host-key-picker-error")
  })

  it("saves public-key preferences without exposing credentials", () => {
    const onSave = vi.fn()
    renderEditor(undefined, onSave)

    chooseLocal()
    fireEvent.change(screen.getByLabelText("Private key path"), { target: { value: "/keys/deploy" } })
    fillRequiredIdentity()
    fireEvent.click(screen.getByRole("button", { name: "Save Host" }))

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      authMethod: "privateKey",
      publicKeyEnabled: true,
      identityFile: "/keys/deploy"
    }), expect.anything())
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("password")
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("passphrase")
  })

  it("discards only the old passphrase after removing a key", () => {
    const onSave = vi.fn()
    renderEditor(undefined, onSave)
    fillRequiredIdentity()

    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "stale-password" } })
    chooseLocal()
    fireEvent.change(screen.getByLabelText("Private key path"), { target: { value: "/keys/deploy" } })
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "stale-passphrase" } })
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }))
    fireEvent.click(screen.getByRole("button", { name: "Save Host" }))

    expect(onSave.mock.calls[0]?.[1]).toEqual({ password: 'stale-password' })
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("identityFile")
  })

  it("preserves an existing agent profile when editing unrelated fields", () => {
    const onSave = vi.fn()
    const ssh = { version: 1, agent: "openssh" } as const
    renderEditor({ ...baseProfile, authMethod: "agent", ssh }, onSave)
    expect(screen.getByRole("checkbox", { name: "SSH Agent" })).toBeChecked()
    fireEvent.click(screen.getByRole('button',{name:'Rename host'}))
    fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Renamed" } })
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ name: "Renamed", authMethod: "agent", ssh }), {})
  })

  it("drops the agent source but keeps jumps when switching to password", () => {
    const onSave = vi.fn()
    renderEditor({ ...baseProfile, authMethod: "agent", ssh: { version: 1, agent: "pageant", jumpHostIds: ["jump"] } }, onSave)
    fireEvent.click(screen.getByRole("checkbox", { name: "SSH Agent" }))
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      authMethod: "password", ssh: { version: 1, jumpHostIds: ["jump"] }
    }), {})
  })

  it("keeps the editor open and shows a safe error when saving fails", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("internal storage detail"))
    renderEditor(undefined, onSave)
    fillRequiredIdentity()

    fireEvent.click(screen.getByRole("button", { name: "Save Host" }))

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Couldn't save this Host"))
    expect(screen.getByLabelText("Label")).toHaveValue("Build host")
    expect(screen.queryByText("internal storage detail")).not.toBeInTheDocument()
  })

  it("can explicitly remove a saved key without sending its path or passphrase", () => {
    const onSave = vi.fn()
    renderEditor({ ...baseProfile, authMethod: "privateKey", identityFile: "/keys/hidden" }, onSave)
    expect(screen.getByLabelText("Private key path")).toHaveValue("")
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "unused" } })
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }))
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "fixture" } })
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ authMethod: "password", publicKeyEnabled: false }), { password: "fixture" })
    expect(onSave.mock.calls[0][0]).not.toHaveProperty("identityFile")
    expect(onSave.mock.calls[0][0]).not.toHaveProperty("hasIdentityFile")
  })

  it("preserves an existing redacted key when the editor key input is left empty", () => {
    const onSave = vi.fn()
    const redacted: BootstrapHostProfile = {
      ...baseProfile,
      authMethod: "privateKey",
      publicKeyEnabled: true,
      hasIdentityFile: true
    }
    renderEditor(redacted, onSave)

    const key = screen.getByLabelText("Private key path")
    expect(key).not.toBeRequired()
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }))

    const saved = onSave.mock.calls[0]?.[0] as HostSaveProfile
    expect(saved).toMatchObject({ authMethod: "privateKey", publicKeyEnabled: true, hasIdentityFile: true })
    expect(saved).not.toHaveProperty("identityFile")
  })
})

function renderEditor(
  profile?: HostProfile,
  onSave = vi.fn(),
  hosts: readonly HostProfile[] = [],
  onChooseIdentityFile = vi.fn(async () => undefined)
): void {
  render(
    <I18nProvider>
      <HostEditor open profile={profile} hosts={hosts} onClose={vi.fn()} onSave={onSave} onChooseIdentityFile={onChooseIdentityFile} />
    </I18nProvider>
  )
}

function fillRequiredIdentity(): void {
  fireEvent.click(screen.getByRole('button',{name:'Rename host'}))
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Build host" } })
  fireEvent.change(screen.getByLabelText("Address"), { target: { value: "server.example.test" } })
  fireEvent.change(screen.getByLabelText("Username"), { target: { value: "deploy" } })
}
