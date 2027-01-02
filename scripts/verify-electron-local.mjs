import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import ssh2 from "ssh2"

// An async waitForFunction predicate can stop polling on the Promise itself.
// Await each IPC result in Node, including when the request never settles.
export async function waitForBridge(check, label, timeoutMs = 10_000) {
  let timer
  let next
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs)
  })
  try {
    while (await Promise.race([check(), timeout]) !== true) {
      await Promise.race([new Promise(resolve => { next = setTimeout(resolve, 50) }), timeout])
    }
  } finally {
    clearTimeout(timer)
    clearTimeout(next)
  }
}

// Use Chromium's file drag store and the real isolated preload, not a renderer File.path mock.
async function dropDiskItems(page, target, files) {
  await target.scrollIntoViewIfNeeded()
  const bounds = await target.boundingBox()
  const x = bounds.x + bounds.width / 2
  const y = bounds.y + bounds.height / 2
  const cdp = await page.context().newCDPSession(page)
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', { type, x, y, data: { items: [], files, dragOperationsMask: 1 } })
    }
  } finally {
    await cdp.detach()
  }
}

function waitForSshHistory(page, count) {
  return waitForBridge(() => page.evaluate(async expected => {
    const history = await window.rocker.history.list()
    return history.filter(item => item.kind === 'ssh' && item.outcome === 'connected' && !item.endedAt).length === expected
  }, count), `${count} active SSH history entries`)
}

// Chromium composition events exercise xterm's helper textarea, not a native IME.
async function checkTerminalContinuity(page, rows, command, first, second, desktop, viewport) {
  const surface = page.locator('.terminal-surface[data-visible="true"]')
  const id = await second.getAttribute('data-session-id')
  const original = await rows.elementHandle()
  const ready = text => rows.filter({ hasText: text }).waitFor()
  // Do not poll for focus: the very first keystroke must reach this PTY.
  const switchAndType = async (button, text) => {
    const expected = await button.getAttribute('data-session-id')
    await page.evaluate(() => {
      window.firstSwitchKey = undefined
      document.addEventListener('keydown', event => {
        const terminal = event.target.closest('.terminal-surface[data-visible="true"]')
        window.firstSwitchKey = [event.key, terminal?.dataset.sessionId, event.target.matches('textarea.xterm-helper-textarea')]
      }, { capture: true, once: true })
    })
    await button.click()
    await page.keyboard.press('Shift')
    await page.keyboard.type(text)
    assert.deepEqual(await page.evaluate(() => window.firstSwitchKey), ['Shift', expected, true])
  }
  for (const [button, prefix] of [[first, 'one'], [second, 'two']]) {
    await switchAndType(button, `printf 'SWITCH_%s\\n' ${prefix}`)
    await page.keyboard.press('ArrowLeft')
  }
  for (const [button, result] of [[first, 'onXe'], [second, 'twXo']]) {
    await switchAndType(button, 'X')
    await page.keyboard.press('Enter')
    await ready(`SWITCH_${result}`)
  }
  console.log('ROCKER_TERMINAL_SWITCH=PASS immediate-shift,first-key,two-cursors')
  await command(`printf 'INPUT_%s\\n' READY; IFS= read -r value; printf 'COMMIT_<%s>\\n' "$value"`)
  await ready('INPUT_READY')
  const cdp = await page.context().newCDPSession(page)
  try {
    const compose = text => cdp.send('Input.imeSetComposition', {
      text, selectionStart: text.length, selectionEnd: text.length
    })
    await compose('zhong')
    await compose('zhongwen')
    await cdp.send('Input.insertText', { text: '中文' })
    await page.keyboard.press('Enter')
    await ready('COMMIT_<中文>')
  } finally {
    await cdp.detach()
  }

  const initial = await rows.locator(':scope > div').count()
  for (const size of [{ width: 940, height: viewport.height + 160 }, viewport]) {
    await page.setViewportSize(size)
    await page.waitForFunction(({ id, initial, restore }) => {
      const count = document.querySelectorAll(`.terminal-surface[data-session-id="${id}"] .xterm-rows > div`).length
      return count > 0 && (restore ? count === initial : count > initial)
    }, { id, initial, restore: size === viewport }, { timeout: 5000 })
    const count = await rows.locator(':scope > div').count()
    await command(`for i in {1..100}; do [ "$(stty size | cut -d' ' -f1)" = ${count} ] && { printf 'FIT_%s\\n' ${count}; break; }; sleep .02; done`)
    await ready(`FIT_${count}`)
  }

  // Gate the producer on the other tab becoming active. Observe IPC without
  // acknowledging it: only xterm can release backpressure on the hidden PTY.
  await command(`printf 'STREAM_%s\\n' READY; for i in {1..500}; do if [ -f .stream-go ]; then awk 'BEGIN{for(i=0;i<81920;i++) printf "%063d\\n", i}'; printf 'STREAM_%s\\n' DONE; break; fi; sleep .05; done`)
  await ready('STREAM_READY')
  await first.click()
  await surface.locator('textarea.xterm-helper-textarea:focus').waitFor({ state: 'attached', timeout: 2000 })
  await page.waitForFunction(id => document.querySelector('.terminal-surface[data-visible="true"]')?.dataset.sessionId === id,
    await first.getAttribute('data-session-id'), { timeout: 5000 })
  await page.evaluate(id => {
    const progress = { bytes: 0, tail: '' }
    const stop = window.rocker.events.onSessionEvent(event => {
      if (event.kind !== 'output' || event.packet.sessionId !== id) return
      progress.bytes += event.packet.bytes.byteLength
      progress.tail = (progress.tail + new TextDecoder().decode(event.packet.bytes)).slice(-512)
    })
    window.streamProbe = { progress, stop }
  }, id)
  try {
    await writeFile(join(desktop, '.stream-go'), 'go', { flag: 'wx' })
    await page.waitForFunction(() => window.streamProbe.progress.tail.includes('STREAM_DONE'), undefined, {timeout: 20000})
    assert.ok(await page.evaluate(() => window.streamProbe.progress.bytes) >= 5 * 1024 * 1024)
    assert.doesNotMatch(await rows.textContent(), /STREAM_DONE/)
  } finally {
    await page.evaluate(() => { window.streamProbe.stop(); delete window.streamProbe })
  }
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await second.click()
  await ready('STREAM_DONE')
  assert.ok(await rows.evaluate((node, previous) => node === previous, original))
  assert.equal(await surface.getAttribute('data-session-id'), id)
  await surface.locator('textarea.xterm-helper-textarea:focus').waitFor({ state: 'attached', timeout: 2000 })
  await page.emulateMedia({ reducedMotion: null })
  await command(`printf 'LIVE_%s\\n' AGAIN`)
  await ready('LIVE_AGAIN')
  await first.click({ button: 'right' })
  await page.locator('.session-menu:focus').waitFor({ timeout: 2000 })
  await page.keyboard.press('Escape')
  await page.locator('.session-menu').waitFor({ state: 'detached', timeout: 2000 })
  assert.ok(await first.evaluate(button => document.activeElement === button))
  assert.equal(await surface.getAttribute('data-session-id'), id)
  await second.click()
  await waitForSshHistory(page, 2)
  console.log('ROCKER_TERMINAL_CONTINUITY=PASS composition,pty-resize,hidden-5MiB,click-input,two-PTY')
}

// Run via verify-openssh-local.mjs --electron after building. All data lives in the daemon fixture.
export async function verifyElectron({ repository, directory, username, port, fingerprint, agentSocket }) {
  assert.equal(process.platform, "linux")
  const { _electron } = await import(process.env.ROCKER_PLAYWRIGHT_CORE ?? "playwright-core")
  const config = join(directory, "desktop")
  const userData = join(config, "Rocker")
  await mkdir(userData, { recursive: true })
  const launch = async () => {
    const app = await _electron.launch({
      executablePath: join(repository, "node_modules/electron/dist/electron"),
      // The row, color and selection assertions below exercise the DOM fallback.
      args: ["--ozone-platform=headless", "--disable-gpu", "--disable-webgl", repository],
      env: { ...process.env, SSH_AUTH_SOCK: agentSocket ?? "", XDG_CONFIG_HOME: config, XDG_CACHE_HOME: config, ELECTRON_RENDERER_URL: "" },
      timeout: 15000
    })
    try {
      // The headless backend cannot answer OS dialogs. Stub only the quit confirmation.
      await app.evaluate(({ dialog }) => {
        const original = dialog.showMessageBox.bind(dialog)
        globalThis.rockerQuitPrompts = []
        dialog.showMessageBox = async (...args) => {
          const options = args.at(-1)
          if (options.message !== "Quit Rocker?") return original(...args)
          globalThis.rockerQuitPrompts.push(options)
          const response = globalThis.cancelNextQuit ? 0 : 1
          globalThis.cancelNextQuit = false
          return { response, checkboxChecked: false }
        }
      })
      assert.equal(await app.evaluate(({ app }) => app.getPath("userData")), userData)
      const page = await app.firstWindow({ timeout: 15000 })
      page.setDefaultTimeout(10000)
      await page.getByRole("heading", { name: "Hosts" }).waitFor()
      return { app, page }
    } catch (error) {
      await app.close()
      throw error
    }
  }

  const diagnostics = async () => (await readFile(join(userData, "diagnostics.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line))
  for (const stale of [false, true]) {
    if (stale) {
      const sessionId = randomUUID()
      await writeFile(join(userData, "workspace.json"), JSON.stringify({ version: 1, windows: [{
        workspaceId: randomUUID(), activeSessionId: sessionId, maximized: false,
        sessions: [{ sessionId, hostId: "old-host", label: "stale-private-label", cols: 80, rows: 24 }]
      }] }))
    }
    const first = await launch()
    try {
      assert.equal(await first.page.evaluate(async () => (await window.rocker.hosts.list()).length), 0)
      assert.equal(await first.page.locator(".terminal-connection-overlay, [data-session-id]").count(), 0)
    } finally {
      await first.app.close()
    }
    const events = await diagnostics()
    const ready = events.findLast(event => event.action === "bootstrap-ready")
    assert.equal(ready?.details.hostCount, 0)
    assert.equal(ready?.details.sessionCount, 0)
    assert.equal(events.some(event => event.action === "startup-sessions-discarded" && event.details.count === 1), stale)
    assert.equal(events.some(event => event.category === "session" || event.category === "connection"), false)
    assert.doesNotMatch(JSON.stringify(events), /stale-private-label|old-host/)
  }
  const identityFile = join(directory, "identity")
  const plainIdentity = join(directory, "no-passphrase")
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", plainIdentity])
  await appendFile(join(directory, "identity.pub"), await readFile(`${plainIdentity}.pub`))
  const vaultPassword = randomUUID()
  const publicKey = ssh2.utils.parseKey(await readFile(plainIdentity + ".pub"))
  const agentKey = agentSocket && ssh2.utils.parseKey(await readFile(join(directory, "agent-key.pub")))
  let agentSignatures = 0
  let refusedPrompts = 0
  const challenge = new ssh2.Server({ hostKeys: [await readFile(join(directory, "host"))] }, client => {
    let signed = false
    client.on("error", () => {})
    client.on("authentication", context => {
      if (context.username === "key-fallback") {
        if (context.method === "password" && context.password === "fixture-response") return context.accept()
        return context.reject(["publickey", "password"])
      }
      const key = context.username === "key-and-code" ? publicKey : context.username.startsWith("agent-") ? agentKey : undefined
      if (key && !signed) {
        if (context.method !== "publickey" || !key.getPublicSSH().equals(context.key.data)) return context.reject(["publickey"])
        if (!context.signature) return context.accept()
        if (key.verify(context.blob, context.signature) !== true) return context.reject()
        if (key === agentKey) agentSignatures++
        signed = true
        return context.reject(["keyboard-interactive"], context.username !== "agent-denied")
      }
      if (context.method !== "keyboard-interactive") return context.reject(["keyboard-interactive"])
      if (context.username === "agent-denied") { refusedPrompts++; return context.reject() }
      context.prompt([{ prompt: "Test code", echo: false }], "Verification", "", answers => {
        if (answers[0] === "fixture-response") context.accept()
        else context.reject()
      })
    })
  })
  challenge.listen(0, "127.0.0.1")
  await once(challenge, "listening")
  const challengePort = challenge.address().port
  await writeFile(join(userData, "host-keys.json"), JSON.stringify({ fingerprints: {
    [`127.0.0.1:${port}`]: fingerprint, [`127.0.0.1:${challengePort}`]: fingerprint
  }, history: [] }), { mode: 0o600 })
  const profile = { id: randomUUID(), host: "127.0.0.1", port, username, identityFile, name: "Fixture", authMethod: "privateKey", favorite: false, notes: "", initialDirectory: join(directory, 'local-desktop') }
  const { app, page } = await launch().catch(error => { challenge.close(); throw error })
  let lastForwardedAt
  const errors = []
  page.on("pageerror", error => errors.push(error.name))
  const target = createServer((_request, response) => response.end("rocker-loopback"))
  const button = name => page.getByRole("button", { name, exact: true })
  const menu = async (item, action) => {
    await item.click({ button: "right" })
    await page.getByRole("menuitem", { name: action, exact: true }).click()
  }
  const checkTerminal = async (windowPage, marker) => {
    const surface = '.terminal-surface[data-visible="true"]'
    await windowPage.waitForFunction(selector => document.querySelector(`${selector} .xterm-rows`)?.textContent.trim().length &&
      !document.querySelector(".terminal-connection-overlay"), surface, { timeout: 10000 })
    await windowPage.locator(`${surface} .xterm-helper-textarea`).focus({ timeout: 10000 })
    // Build the marker in the shell. Echoing only the typed command cannot pass this assertion.
    await windowPage.keyboard.type(`printf 'ROCKER_%s\\n' '${marker}'`, { delay: 20 })
    await windowPage.keyboard.press("Enter")
    await windowPage.waitForFunction(({ surface, expected }) => document.querySelector(`${surface} .xterm-rows`)?.textContent.includes(expected),
      { surface, expected: `ROCKER_${marker}` }, { timeout: 10000 })
  }
  try {
    await page.evaluate(profile => window.rocker.hosts.save({ profile }), { ...profile, identityFile: plainIdentity })
    const keyOnlyProbe = await page.evaluate(id => window.rocker.hosts.testConnection(id), profile.id)
    assert.equal(keyOnlyProbe.status, "reachable", keyOnlyProbe.reason)
    const challengeId = randomUUID()
    await page.evaluate(profile => window.rocker.hosts.save({ profile }), {
      ...profile, id: challengeId, name: "Challenge", port: challengePort, identityFile: plainIdentity, username: "key-fallback"
    })
    for (const action of ["Enter", "Escape"]) {
      const pending = page.evaluate(id => window.rocker.hosts.testConnection(id), challengeId)
      const field = page.getByRole("dialog", { name: "Private key login failed" }).getByLabel("Password")
      const earlyResult = await Promise.race([field.waitFor(), pending])
      if (earlyResult) assert.fail(`Missing fallback prompt: ${earlyResult.reason}`)
      assert.equal(await field.getAttribute("type"), "password")
      assert.equal(await field.inputValue(), "")
      assert.equal(await field.evaluate(node => node === document.activeElement), true)
      if (action === "Enter") await field.fill("fixture-response")
      await page.keyboard.press(action)
      const result = await pending
      if (action === "Enter") assert.equal(result.status, "reachable", result.reason)
      else assert.deepEqual(result, { status: "failed", reason: "cancelled" })
      await field.waitFor({ state: "detached" })
      const stored = await page.evaluate(async id => (await window.rocker.hosts.list()).find(h => h.id === id), challengeId)
      assert.equal(stored.authMethod, "privateKey")
    }
    console.log("ROCKER_KEY_FALLBACK=PASS one-time-password,Enter,Escape,key-retained")
    await page.evaluate(profile => window.rocker.hosts.save({ profile }), {
      ...profile, id: challengeId, name: "Challenge", port: challengePort, identityFile: undefined,
      authMethod: "agent", ssh: { version: 1, interactive: "only" }
    })
    const cases = [["Enter"], ["Escape"], ["Enter", "key-and-code"]]
    if (agentSocket) cases.push(["Enter", "agent-denied"], ["Enter", "agent-accepted"], ["Escape", "agent-accepted"])
    for (const [key, mfa] of cases) {
      if (mfa) await page.evaluate(profile => window.rocker.hosts.save({ profile }), {
        ...profile, id: challengeId, name: "Challenge", port: challengePort,
        authMethod: mfa === "key-and-code" ? "privateKey" : "agent",
        identityFile: mfa === "key-and-code" ? plainIdentity : undefined,
        username: mfa, ssh: { version: 1, interactive: "after-primary" }
      })
      const pending = page.evaluate(id => window.rocker.hosts.testConnection(id), challengeId)
      if (mfa === "agent-denied") {
        assert.deepEqual(await pending, { status: "failed", reason: "authentication" })
        assert.equal(refusedPrompts, 0)
        continue
      }
      const field = page.getByLabel("Test code")
      const earlyResult = await Promise.race([field.waitFor(), pending])
      if (earlyResult) assert.fail(`Missing ${mfa ?? "keyboard"} prompt: ${earlyResult.reason}`)
      assert.equal(await field.getAttribute("type"), "password")
      assert.equal(await field.evaluate(node => node === document.activeElement), true)
      await field.fill("fixture-response")
      await page.keyboard.press(key)
      const result = await pending
      if (key === "Enter") assert.equal(result.status, "reachable", result.reason)
      else assert.deepEqual(result, { status: "failed", reason: "cancelled" })
      await field.waitFor({ state: "detached" })
    }
    if (agentSocket) {
      assert.equal(agentSignatures, 3)
      console.log("ROCKER_AGENT_MFA=PASS signed,partial-success,denial,Enter,Escape")
    }
    await page.evaluate(id => window.rocker.hosts.remove(id), challengeId)
    // Linux headless runners may lack a system keyring. Use the application's encrypted vault.
    await page.evaluate(async ({ profile, vaultPassword }) => {
      await window.rocker.credentials.enableVault(vaultPassword)
      await window.rocker.hosts.save({ profile, credentials: { passphrase: "fixture-passphrase" } })
    }, { profile, vaultPassword })
    const retained = await page.evaluate(async id => {
      const hosts = window.rocker.hosts
      const listed = (await hosts.list()).find(item => item.id === id)
      const favorite = await hosts.setFavorite(id, true)
      const restored = await hosts.setFavorite(id, false)
      if (![listed, favorite, restored].every(item => item?.hasIdentityFile === true && !("identityFile" in item))) return false
      await hosts.save({ profile: restored })
      return true
    }, profile.id)
    assert.equal(retained, true, "Expected redacted host views before key authentication")
    const probe = await page.evaluate(id => window.rocker.hosts.testConnection(id), profile.id)
    assert.equal(probe.status, "reachable", probe.reason)
    console.log("ROCKER_HOST_VIEW=PASS list,favorite,redacted-save,key-auth")
    const secondProfile = { ...profile, name: "Second", id: randomUUID(), identityFile: plainIdentity }
    await page.evaluate(profile => window.rocker.hosts.save({ profile }), secondProfile)
    // Some headless Linux runners have no Desktop directory. Use only the isolated fixture.
    const desktop = join(directory, "local-desktop")
    await mkdir(join(desktop, "sample-folder"), { recursive: true })
    // Two saved profiles point to the isolated loopback account, in separate directories.
    const from = join(directory, "relay-tree")
    const to = join(desktop, "relay-tree")
    await mkdir(join(from, "nested"), { recursive: true })
    await mkdir(join(to, "nested"), { recursive: true })
    await writeFile(join(from, "nested", "update.txt"), "new remote payload")
    await writeFile(join(to, "nested", "update.txt"), "old")
    await writeFile(join(to, "nested", "keep.txt"), "target only")
    await app.evaluate(({ app }, path) => app.setPath("desktop", path), desktop)
    await page.reload()
    const host = button(`Fixture, SSH, ${username}`)
    await host.waitFor()
    await button("SFTP").click()
    const leftSource = page.getByRole('button', { name: /^Left pane source:/ })
    const rightSource = page.getByRole('button', { name: /^Right pane source:/ })
    const pickerHost = page.getByRole('button', { name: /^Right pane source: Select a host/i })
    const search = page.getByRole('combobox', { name: 'Filter hosts' })
    await pickerHost.waitFor()
    assert.equal(await page.locator('.sftp-empty-source:visible').count(), 2)
    assert.equal(await page.getByRole('row', { name: /sample-folder/ }).count(), 0)
    await leftSource.click()
    await page.getByRole('option', { name: 'Local', exact: true }).click()
    await page.getByRole("row", { name: /sample-folder/ }).waitFor()
    const fileSearch = page.getByRole('searchbox', { name: /Local.*Search files/ })
    await fileSearch.fill('SAMPLE')
    await page.locator('.sftp-match strong', { hasText: 'sample' }).waitFor()
    await fileSearch.press('Escape')
    assert.equal(await fileSearch.inputValue(), '')
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    await page.setViewportSize({ width: 2048, height: 1080 })
    assert.equal(await page.locator('.sftp-file-search:visible').evaluate(node => node.offsetWidth), 208)
    await writeFile(join(desktop, '.refresh-local'), 'local')
    await page.getByRole('switch', { name: 'Local: Show hidden files' }).press('Space')
    await page.getByRole('button', { name: 'Local: Refresh' }).click()
    await page.getByRole('row', { name: /\.refresh-local/ }).waitFor()
    await page.getByRole('switch', { name: 'Local: Show hidden files' }).click()
    const geometry = await page.locator('.sftp-workspace-page:visible').evaluate(node => {
      const stage = node.closest('.workspace-stage').getBoundingClientRect()
      const panes = [...node.children].map(pane => pane.getBoundingClientRect())
      return [stage.width, panes[0].width, panes[1].width, panes[1].left - panes[0].right,
        panes[0].left - stage.left, stage.right - panes[1].right, stage.bottom - panes[0].bottom, panes[0].top - stage.top]
    })
    assert.ok(geometry[0] > 1480, String(geometry))
    assert.ok(Math.abs(geometry[1] - geometry[2]) < 1, String(geometry))
    assert.deepEqual(geometry.slice(3), [1, 0, 0, 0, 0])
    await page.setViewportSize(viewport)
    await pickerHost.press("Enter")
    await search.fill('Fixture')
    await search.press('Enter')
    const home = page.locator('[data-pane="remote"]:visible .sftp-pane-breadcrumb [aria-current="location"]').filter({ hasText: basename(homedir()) })
    await home.waitFor()
    await home.click()
    const fullPath = page.locator('.sftp-pane-breadcrumb input[readonly]:visible')
    assert.equal(await fullPath.inputValue(), homedir())
    await fullPath.press('Escape')
    const standalone = page.locator('.session-content-host:visible')
    const id = await standalone.getAttribute("data-session-id")
    // Exercise the real bridge against a missing directory inside the isolated loopback fixture.
    const source = join(desktop, 'retry.txt')
    await writeFile(source, 'keep source')
    await page.evaluate(async ({ id, source, destination }) => {
      const selection = await window.rocker.sftp.chooseUpload(id, destination, source)
      await window.rocker.sftp.upload(selection.selectionId, false)
    }, { id, source, destination: join(desktop, 'absent') })
    await button('Retry transfer').press('Enter')
    await waitForBridge(() => page.evaluate(async id => {
      const [task] = await window.rocker.sftp.listTransfers(id)
      return task?.attempt === 2 && task.status === 'failed'
    }, id), 'failed SFTP attempt 2')
    await page.setViewportSize({ width: 900, height: 640 })
    const footer = standalone.locator('.sftp-transfer-footer')
    await footer.getByRole('button', { name: 'Clear transfer record and retry data' }).press('Enter')
    await footer.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(id => window.rocker.sftp.listTransfers(id), id), [])
    assert.equal(await readFile(source, 'utf8'), 'keep source')
    await page.setViewportSize(viewport)
    console.log('ROCKER_SFTP_DISMISS=PASS failed-upload,keyboard-retry,clear,source-preserved')
    await leftSource.click()
    await search.fill(secondProfile.name)
    await search.press('Enter')
    await home.nth(1).waitFor()
    assert.equal(await home.count(), 2)
    assert.equal(await standalone.nth(1).getAttribute('data-session-id'), id)
    const pair = page.locator('.sftp-file-pane:visible')
    const widths = await pair.evaluateAll(panes => panes.map(pane => pane.getBoundingClientRect().width))
    assert.equal(widths.length, 2)
    assert.ok(Math.abs(widths[0] - widths[1]) < 1)
    await page.locator('.sftp-file-pane:visible [role="status"]').waitFor({ state: 'hidden' })
    assert.equal(await page.locator('.sftp-file-pane:visible [role="alert"]').count(), 0)
    if (process.env.ROCKER_PANE_CAPTURE) await page.screenshot({ path: process.env.ROCKER_PANE_CAPTURE })
    await rightSource.click()
    assert.equal(await page.getByRole('option', { name: /^Second/ }).getAttribute('aria-disabled'), 'true')
    await search.fill(secondProfile.name)
    await search.press('Enter')
    await search.press('Escape')
    assert.equal(await standalone.nth(1).getAttribute('data-session-id'), id)
    // Navigate only the left pane to the isolated fixture, then move focus back to the right.
    const leftRemote = pair.first()
    const leftId = await standalone.first().getAttribute('data-session-id')
    for (const part of homedir().split('/').filter(Boolean).reverse()) {
      await leftRemote.locator('[aria-current=location]').filter({ hasText: part }).waitFor()
      await leftRemote.getByRole('button', { name: 'Parent folder' }).click()
    }
    let prefix = ''
    for (const part of directory.split('/').filter(Boolean)) {
      prefix += `/${part}`
      await leftRemote.locator(`[data-entry-path=${JSON.stringify(prefix)}]`).dblclick()
    }
    const remoteDesktop = leftRemote.locator(`[data-entry-path=${JSON.stringify(desktop)}]`)
    await remoteDesktop.waitFor()
    const standaloneFile = join(directory, 'standalone.txt')
    await writeFile(standaloneFile, 'left only')
    await rightSource.focus()
    await dropDiskItems(page, remoteDesktop, [standaloneFile])
    await waitForBridge(() => page.evaluate(async workspaceId => {
      const tasks = await window.rocker.sftp.listTransfers(workspaceId)
      return tasks.some(task => task.name === 'standalone.txt' && task.status === 'completed')
    }, leftId), 'external drop on the non-focused remote pane')
    assert.equal(await readFile(join(desktop, 'standalone.txt'), 'utf8'), 'left only')
    assert.deepEqual(await page.evaluate(id => window.rocker.sftp.listTransfers(id), id), [])
    console.log('ROCKER_SFTP_DUAL_DROP=PASS standalone,left-target,right-focus,contents')
    const rightRemote = pair.last()
    for (const part of homedir().split('/').filter(Boolean).reverse()) {
      await rightRemote.locator('[aria-current=location]').filter({ hasText: part }).waitFor()
      await rightRemote.getByRole('button', { name: 'Parent folder' }).click()
    }
    prefix = ''
    for (const part of desktop.split('/').filter(Boolean)) {
      prefix += `/${part}`
      await rightRemote.locator(`[data-entry-path=${JSON.stringify(prefix)}]`).dblclick()
    }
    await rightRemote.locator(`[data-entry-path=${JSON.stringify(to)}]`).waitFor()
    const dragTree = async () => {
      await rightRemote.locator(`[data-entry-path=${JSON.stringify(to)}]`).waitFor()
      await leftRemote.locator(`[data-entry-path=${JSON.stringify(from)}][draggable=true]`).waitFor()
      const area = rightRemote.locator('.sftp-file-table-body')
      const bounds = await area.boundingBox()
      await leftRemote.locator(`[data-entry-path=${JSON.stringify(from)}]`).dragTo(area, {
        targetPosition: { x: 24, y: bounds.height - 24 }
      })
    }
    await dragTree()
    const conflict = page.locator('dialog.copy-decision')
    await conflict.waitFor({ timeout: 5000 })
    assert.ok(await conflict.getByRole("radio", { name: "Save a copy" }).isChecked())
    await conflict.getByRole("radio", { name: "Merge and overwrite" }).check()
    assert.equal(await readFile(join(to, "nested", "update.txt"), "utf8"), "old")
    await conflict.getByRole("button", { name: "Confirm merge" }).click()
    await standalone.last().getByText("Folder merged", { exact: true }).waitFor({ timeout: 10000 })
    assert.equal(await readFile(join(to, "nested", "update.txt"), "utf8"), "new remote payload")
    assert.equal(await readFile(join(to, "nested", "keep.txt"), "utf8"), "target only")
    await dragTree()
    await conflict.waitFor({ timeout: 5000 })
    assert.ok(await conflict.getByRole("radio", { name: "Save a copy" }).isChecked())
    await conflict.getByRole("button", { name: "Save copy" }).click()
    await rightRemote.locator(`[data-entry-path=${JSON.stringify(to + "_copy")}]`).waitFor({ timeout: 10000 })
    assert.equal(await readFile(join(to + "_copy", "nested", "update.txt"), "utf8"), "new remote payload")
    assert.equal(await readFile(join(from, "nested", "update.txt"), "utf8"), "new remote payload")
    console.log("ROCKER_SFTP_RELAY=PASS drag,confirm,merge,keep-target,sibling-copy,source-preserved")
    const closeFiles = async source => {
      await source.focus()
      await page.keyboard.press('Control+Shift+p')
      const command = page.getByRole('searchbox', { name: 'Search commands' })
      await command.fill('Close session')
      await page.getByRole('option', { name: 'Close session', exact: true }).click()
      await command.waitFor({ state: 'hidden' })
    }
    await closeFiles(leftSource)
    await page.getByRole('button', { name: /^Left pane source: Select a host/i }).waitFor()
    await rightSource.click()
    await page.getByRole('option', { name: 'Local', exact: true }).click()
    await leftSource.click()
    await search.fill('Fixture')
    await search.press('Enter')
    assert.equal(await standalone.getAttribute('data-session-id'), id)
    assert.equal(await pair.nth(1).getAttribute('data-pane'), 'local')
    await pair.nth(1).getByRole('row', { name: /sample-folder/ }).waitFor()
    await button("Hosts").click()
    await menu(host, "Open SFTP")
    // The right pane was navigated to the fixture above. Reuse must preserve its location.
    await standalone.locator('[aria-current=location]').filter({ hasText: basename(desktop) }).waitFor()
    await standalone.locator(`[data-pane=remote] [data-entry-path=${JSON.stringify(to + "_copy")}]`).waitFor()
    assert.equal(await standalone.getAttribute("data-session-id"), id)
    assert.equal(await button("SFTP").getAttribute("aria-current"), "page")
    assert.equal(await page.locator('.session-activate-button').count(), 0)
    await closeFiles(rightSource)
    await pickerHost.waitFor()
    await button("Hosts").click()
    await menu(host, "Edit Host")
    const charset = page.locator('.host-editor select:visible').last()
    await charset.click()
    assert.ok(await charset.evaluate(node => node.matches(':open')))
    await page.keyboard.press('Escape')
    assert.ok(await charset.isVisible())
    assert.ok(await charset.evaluate(node => !node.matches(':open')))
    await page.keyboard.press('Escape')
    await page.locator('.host-editor').waitFor({ state: 'detached' })
    console.log('ROCKER_SELECT_ESCAPE=PASS picker,editor')
    console.log("ROCKER_SFTP_LOCAL=PASS idle,search,host-picker,Enter,duplicate-guard,host-reuse,close,geometry", geometry)
    target.listen(0, "127.0.0.1")
    await once(target, "listening")
    const remotePort = target.address().port
    const picker = page.locator("dialog.service-picker")
    const discoveredTarget = picker.getByRole("button", { name: `Forward port ${remotePort}`, exact: true })
    await menu(host, "Open Forwarding")
    await page.locator('.pf-screen[data-mode="host"] .scan:enabled').waitFor()
    assert.equal(await discoveredTarget.count(), 0)
    await page.setViewportSize({ width: 900, height: 640 })
    const scanButton = button("Scan remote services")
    assert.equal(await scanButton.innerText(), "Scan remote services")
    assert.equal(await scanButton.locator('span').isVisible(), true)
    await scanButton.press('Enter')
    await discoveredTarget.waitFor()
    const switchSize = control => control.evaluate(node => {
      const knob = node.querySelector('i')
      return [node.offsetWidth, node.offsetHeight, knob.offsetWidth, knob.offsetHeight]
    })
    const newSize = await switchSize(discoveredTarget)
    assert.deepEqual(newSize, [112, 28, 18, 18])
    assert.equal(await page.locator('[data-session-id], .terminal-surface').count(), 0)
    await page.keyboard.press("Escape")
    await picker.waitFor({ state: "detached" })
    await page.setViewportSize(viewport)
    await button("Hosts").click()
    await host.dblclick()
    await waitForSshHistory(page, 1)
    await checkTerminal(page, "FIRST")
    await page.keyboard.type(`printf 'INITIAL_%s\\n' "\${PWD##*/}"`)
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('.terminal-surface[data-visible="true"] .xterm-rows')?.textContent.includes('INITIAL_local-desktop'))
    console.log('ROCKER_INITIAL_DIRECTORY=PASS real-pty')
    const firstSsh = button("SSH Fixture")
    const terminalRows = page.locator('.terminal-surface[data-visible="true"] .xterm-rows')
    const pasteBlock = text => page.locator('.terminal-surface[data-visible="true"] textarea.xterm-helper-textarea').evaluate((field, value) => {
      const data = new DataTransfer()
      data.setData('text/plain', value)
      field.dispatchEvent(new ClipboardEvent('paste', { clipboardData:data, bubbles:true, cancelable:true }))
    }, text)
    const commandLine = async command => {
      await page.keyboard.type(command)
      await page.keyboard.press('Enter')
    }
    await commandLine('bash --noprofile --norc -i')
    const rowHeight = () => terminalRows.locator(':scope > div').first().evaluate(row => row.getBoundingClientRect().height)
    const shellHeight = await rowHeight()
    await commandLine(`printf '\\033[?1049h\\033[HGRID_%s' ALT; read -r; printf '\\033[?1049lGRID_%s\\n' BACK`)
    await terminalRows.filter({hasText:'GRID_ALT'}).waitFor()
    const alternateHeight = await rowHeight()
    assert.ok(shellHeight > 0)
    assert.equal(alternateHeight, shellHeight)
    await page.keyboard.press('Enter')
    await terminalRows.filter({hasText:'GRID_BACK'}).waitFor()
    assert.equal(await rowHeight(), shellHeight)
    assert.match(await terminalRows.textContent(), /INITIAL_local-desktop/)
    console.log('ROCKER_GRID=PASS real-pty,dom,alternate,restore', {shellHeight,alternateHeight})
    // Exercise the real PTY, parser and context menu without touching the desktop clipboard.
    await page.evaluate(() => {
      let value = ''
      Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {
        writeText: async text => { value = text }, readText: async () => value
      }})
    })
    try {
      const encoded = Buffer.from('OSC52_OK').toString('base64')
      await commandLine(`printf '\\033[?1049h\\033[H\\033]52;c;${encoded.slice(0,4)}'; sleep 0.1; printf '${encoded.slice(4)}\\007COPY_%s\\n' READY; read -r line; printf '\\033[?1049lROUND_%s\\n' "$line"`)
      await terminalRows.filter({hasText:'COPY_READY'}).waitFor()
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'OSC52_OK')
      await page.locator('.terminal-surface[data-visible="true"] .xterm-screen').click({button:'right'})
      await terminalRows.filter({hasText:'OSC52_OK'}).waitFor()
      await page.keyboard.press('Enter')
      await terminalRows.filter({hasText:'ROUND_OSC52_OK'}).waitFor()
      console.log('ROCKER_OSC52=PASS real-pty,alternate,split-write,isolated-clipboard,right-click')
    } finally {
      await page.evaluate(() => Reflect.deleteProperty(navigator, 'clipboard'))
    }
    await commandLine(`bind 'set enable-bracketed-paste on'; printf 'MODE_%s\\n' ENABLED`)
    await terminalRows.filter({hasText:'MODE_ENABLED'}).waitFor()
    await pasteBlock("printf 'BLOCK_%s\\n' FIRST\r\n\n  printf 'BLOCK_%s\\n' SECOND\n")
    await terminalRows.filter({hasText:'SECOND'}).waitFor()
    assert.doesNotMatch(await terminalRows.textContent(), /BLOCK_FIRST|BLOCK_SECOND/)
    await page.keyboard.press('Enter')
    await terminalRows.filter({hasText:'BLOCK_SECOND'}).waitFor()
    assert.equal((await terminalRows.textContent()).match(/BLOCK_FIRST/g)?.length, 1)
    await commandLine(`bind 'set enable-bracketed-paste off'; printf 'MODE_%s\\n' DISABLED`)
    await terminalRows.filter({hasText:'MODE_DISABLED'}).waitFor()
    await pasteBlock('echo SHOULD_NOT_APPEAR\r')
    const warning = page.locator('dialog.terminal-dialog')
    await warning.waitFor()
    assert.equal(await warning.getByRole('button', {name:'Cancel'}).evaluate(el => el.matches(':focus')), true)
    await page.keyboard.press('Escape')
    await warning.waitFor({state:'detached'})
    await commandLine(`printf 'Error CHECK_%s\\n' SAFE`)
    await terminalRows.filter({hasText:'CHECK_SAFE'}).waitFor()
    assert.doesNotMatch(await terminalRows.textContent(), /SHOULD_NOT_APPEAR/)
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.xterm-rows > div')).some(row =>
      row.textContent.startsWith('Error CHECK_SAFE') && Array.from(row.children)
        .filter(el => getComputedStyle(el).color === 'rgb(255, 119, 117)').map(el => el.textContent).join('') === 'Error'), undefined, {timeout:3000})
    await commandLine('exit')
    console.log('ROCKER_PASTE=PASS bash,bracketed-block,manual-submit,unbracketed-cancel,keyword-color')
    await page.keyboard.type("LS_COLORS=di=34:ex=32 ls --color=always -1d /bin/ls /etc; printf '\\033[1mBOLD\\n\\033[34mBLUE\\n\\033[0mROCKER_%s\\n' RESET", { delay: 10 })
    await page.keyboard.press("Enter")
    await terminalRows.filter({ hasText: "ROCKER_RESET" }).waitFor()
    const readOutput = () => terminalRows.evaluate(container => {
      const rows = Array.from(container.children)
      const end = rows.findIndex(row => row.textContent.trim() === "ROCKER_RESET")
      const sample = rows.slice(end - 4, end + 1)
      return {
        background: getComputedStyle(container.closest('.xterm').querySelector('.xterm-viewport')).backgroundColor,
        text: sample.map(row => row.textContent.trim()),
        colors: sample.map(row => getComputedStyle(row.firstElementChild).color),
        weights: sample.map(row => getComputedStyle(row.firstElementChild).fontWeight),
        strokes: sample.map(row => getComputedStyle(row.firstElementChild).webkitTextStrokeWidth),
        spacing: sample.map(row => row.getBoundingClientRect().top - sample[0].getBoundingClientRect().top),
        height: sample[0].getBoundingClientRect().height
      }
    })
    const output = await readOutput()
    console.log('ROCKER_TERMINAL_OUTPUT', output)
    assert.equal(output.background, 'rgb(31, 31, 31)')
    assert.deepEqual(output.text, ['/bin/ls', '/etc', 'BOLD', 'BLUE', 'ROCKER_RESET'])
    assert.deepEqual(output.colors, ['rgb(89, 185, 127)', 'rgb(81, 141, 209)', 'rgb(100, 189, 134)', 'rgb(105, 157, 218)', 'rgb(100, 189, 134)'])
    assert.deepEqual(output.weights, ['400', '400', '700', '700', '400'])
    assert.deepEqual(output.strokes, ['0.12px', '0.2px', '0px', '0px', '0.12px'])
    assert.deepEqual(output.spacing, output.text.map((_, index) => index * output.height))
    await button("Hosts").click()
    await firstSsh.click()
    assert.deepEqual(await readOutput(), output)
    const [settings] = await Promise.all([
      app.waitForEvent("window", { timeout: 10000 }), button("Settings").click()
    ])
    settings.setDefaultTimeout(10000)
    await settings.getByRole("heading", { name: "Settings" }).waitFor()
    assert.equal(await settings.locator(".sidebar, .workspace-stage").count(), 0)
    assert.equal(await firstSsh.getAttribute("aria-current"), "page")
    const size = settings.getByRole('combobox', { name: 'Sidebar font size' })
    assert.equal(await size.inputValue(), '14')
    await size.selectOption('12')
    await page.waitForFunction(() => ['.nav-item', '.session-name'].every(selector => getComputedStyle(document.querySelector(selector)).fontSize === '12px'))
    assert.deepEqual(await readOutput(), output)
    const themePicker = settings.getByRole('combobox', { name: 'Theme', exact: true })
    assert.equal(await themePicker.isEnabled(), true)
    assert.deepEqual(await themePicker.evaluate(el => Array.from(el.options, o => o.value)), ['forest'])
    await page.evaluate(() => window.rocker.settings.update({ globalThemeId: 'paper' }))
    assert.equal(await page.evaluate(async () => (await window.rocker.settings.get()).globalThemeId), 'forest')
    assert.deepEqual(await readOutput(), output)
    await settings.getByRole('tab', { name: 'Terminal', exact: true }).click()
    const font = settings.getByRole('combobox', { name: 'Terminal font' })
    assert.equal(await font.inputValue(), 'Rocker JetBrains Mono')
    const originalTerminal = await terminalRows.elementHandle()
    const families = ['JetBrains Mono', 'Cascadia Mono', 'Fira Code', 'Source Code Pro', 'IBM Plex Mono']
    assert.deepEqual(await font.locator('option').allTextContents(), families)
    for (const name of [...families, families[0]]) {
      const family = 'Rocker ' + name
      if (await font.inputValue() !== family) await font.selectOption(family)
      await page.waitForFunction(({ rows, family }) => rows.isConnected &&
        getComputedStyle(rows.firstElementChild).fontFamily.replaceAll('"', '').split(',')[0] === family &&
        Array.from(document.fonts).some(face => face.family.replaceAll('"', '') === family && face.status === 'loaded'),
        { rows: originalTerminal, family }, { timeout: 10000 })
      assert.deepEqual((await readOutput()).text, output.text)
    }
    assert.deepEqual(await readOutput(), output)
    await button("Settings").click()
    assert.equal(app.windows().length, 2)
    await page.evaluate(() => window.rocker.app.openSettings("trust"))
    await settings.getByRole("heading", { name: "Trust", exact: true }).waitFor()
    await settings.close()
    const [reopened] = await Promise.all([
      app.waitForEvent("window", { timeout: 10000 }), button("Settings").click()
    ])
    await reopened.locator('.settings-window[data-theme="forest"]').waitFor({ timeout: 10000 })
    assert.equal(await reopened.getByRole('combobox', { name: 'Sidebar font size' }).inputValue(), '12')
    await reopened.mouse.move(0, 0)
    assert.deepEqual(await reopened.getByRole('combobox', { name: 'Theme', exact: true }).evaluate(el => {
      const style = getComputedStyle(el)
      return [style.backgroundColor, style.height, style.borderRadius, style.appearance]
    }), ['rgb(40, 45, 49)', '39px', '11px', 'base-select'])
    await reopened.getByRole("combobox", { name: "Theme", exact: true }).selectOption("forest", { timeout: 10000 })
    await page.locator('.app-shell[data-theme="forest"]').waitFor()
    assert.equal(await reopened.locator('.theme-preview[data-theme="forest"]').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(59, 65, 71)')
    await reopened.close()
    assert.deepEqual(await readOutput(), output)
    assert.equal(await page.locator('.terminal-surface[data-visible="true"] .xterm-rows').evaluate(el => el.textContent.includes("ROCKER_FIRST")), true)
    await checkTerminal(page, "AFTER_SETTINGS")
    await button('Open SFTP').click()
    const attachedRemote = page.locator('[data-attached=true] [data-pane=remote]:visible')
    const folder = attachedRemote.getByRole('row', { name: /sample-folder/ })
    await folder.waitFor()
    await writeFile(join(desktop, '.refresh-remote'), 'remote')
    const remoteSearch = attachedRemote.getByRole('searchbox')
    await remoteSearch.fill('refresh-remote')
    await attachedRemote.getByRole('switch').click()
    await attachedRemote.getByRole('button', { name: /: Refresh$/ }).click()
    await attachedRemote.locator('.sftp-match strong', { hasText: 'refresh-remote' }).waitFor()
    assert.equal(await remoteSearch.inputValue(), 'refresh-remote')
    await remoteSearch.press('Escape')
    await attachedRemote.getByRole('switch').click()
    await folder.waitFor()
    const diskFile = join(directory, 'drop name.txt')
    const diskFolder = join(directory, 'drop-folder')
    await writeFile(diskFile, 'external disk file')
    await mkdir(diskFolder)
    await writeFile(join(diskFolder, 'inner.txt'), 'nested disk file')
    await dropDiskItems(page, folder, [diskFile, diskFolder])
    const dropTarget = join(desktop, 'sample-folder')
    await waitForBridge(async () => {
      try {
        return await readFile(join(dropTarget, 'drop name.txt'), 'utf8') === 'external disk file' &&
          await readFile(join(dropTarget, 'drop-folder', 'inner.txt'), 'utf8') === 'nested disk file'
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return false
      }
    }, 'external file and directory via attached SFTP')
    console.log('ROCKER_SFTP_DROP=PASS disk-file,directory,attached,subfolder,contents')
    await menu(firstSsh, 'Close SFTP')
    await button('Open SFTP').waitFor()
    await page.locator('.terminal-surface[data-visible=true] .xterm').click()
    // The first shell changes directory normally, with no OSC 7 integration.
    await page.keyboard.type("cd /var", { delay: 15 })
    await page.keyboard.press("Enter")
    await checkTerminal(page, "FIRST_DIRECTORY")
    console.log("ROCKER_SETTINGS_WINDOW=PASS native,reuse,trust,theme-sync,reopen,live-PTY")
    await menu(firstSsh, "Duplicate")
    const secondSsh = button("SSH Fixture (1)")
    await secondSsh.waitFor()
    await waitForSshHistory(page, 2)
    await checkTerminal(page, "BEFORE_STREAM")
    await checkTerminalContinuity(page, terminalRows, commandLine, firstSsh, secondSsh, desktop, viewport)
    // The later PF check expects this marker in the visible viewport, not scrollback.
    await checkTerminal(page, "SECOND")
    // Only this controlled fixture emits a shell integration signal. The client never types it.
    await page.keyboard.type("cd /tmp && printf '\\033]7;file://127.0.0.1/tmp\\007'", { delay: 15 })
    await page.keyboard.press("Enter")
    await checkTerminal(page, "DIRECTORY")
    const bounds = selector => page.locator(selector).evaluate(node => {
      const { top, bottom, height } = node.getBoundingClientRect()
      return { top, bottom, height }
    })
    const terminalBounds = await bounds('.terminal-surface[data-visible="true"] .xterm')
    const stageBounds = await bounds('.workspace-stage')
    const matchesTitleBar = selector => page.locator(selector).evaluate(node =>
      getComputedStyle(node).backgroundColor === getComputedStyle(document.querySelector('.workspace > .window-chrome')).backgroundColor)
    assert.equal(await matchesTitleBar('.terminal-surface[data-visible="true"] .xterm-viewport'), true)
    assert.equal(await page.locator('.terminal-surface[data-visible="true"] .xterm-viewport').evaluate(node =>
      getComputedStyle(node).backgroundColor === getComputedStyle(document.querySelector('.session-activate-button[aria-current="page"]')).backgroundColor), true)
    const location = page.locator('[data-pane="remote"]:visible .sftp-pane-breadcrumb [aria-current="location"]')
    await button("Open SFTP").click()
    await location.filter({ hasText: /^tmp$/ }).waitFor()
    const filesBounds = await bounds('.sftp-workspace-page:visible')
    assert.equal(await matchesTitleBar('.sftp-workspace-shell:visible'), true)
    assert.equal(await secondSsh.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(50, 56, 61)')
    assert.equal(await matchesTitleBar('.session-activate-button[aria-current="page"]'), true)
    console.log('ROCKER_TITLE_BAR=PASS terminal,session-sftp')
    console.log('ROCKER_VIEW_BOUNDS', { stageBounds, terminalBounds, filesBounds })
    assert.deepEqual(terminalBounds, stageBounds)
    assert.deepEqual(filesBounds, stageBounds)
    assert.equal(await secondSsh.getAttribute("aria-current"), "page")
    await button("Show Terminal").click()
    await button("Show SFTP").click()
    await location.filter({ hasText: /^tmp$/ }).waitFor()
    await menu(firstSsh, "Open SFTP")
    await location.filter({ hasText: /^var$/ }).waitFor()
    console.log("ROCKER_ELECTRON_PTY_DIRECTORY=PASS context-menu-without-OSC7,duplicate-with-OSC7")
    assert.equal(await firstSsh.getAttribute("aria-current"), "page")
    assert.equal(await page.locator('.session-activate-button[data-session-kind="sftp"]').count(), 0)
    const hidden = page.locator('[data-pane="remote"]:visible').getByRole('switch', { name: /: Show hidden files$/ })
    assert.equal(await hidden.isChecked(), false)
    await hidden.press('Space')
    assert.equal(await hidden.isChecked(), true)
    const verify = page.getByRole("checkbox", { name: "Verify SHA-256" })
    await verify.check()
    await button("Open Forwarding").click()
    await page.locator('.pf-screen[data-mode="host"]').waitFor()
    assert.equal(await button("PF Fixture").count(), 0)
    await button("Scan remote services").click()
    await page.locator('.scan:enabled').waitFor()
    await discoveredTarget.click()
    assert.equal(await page.getByLabel("Remote port", { exact: true }).inputValue(), String(remotePort))
    const reservation = createServer()
    reservation.listen(0, "127.0.0.1")
    await once(reservation, "listening")
    const localPort = reservation.address().port
    await new Promise(resolve => reservation.close(resolve))
    await page.getByLabel("Profile name", { exact: true }).fill("Fixture")
    await page.getByLabel("Local port", { exact: true }).fill(String(localPort))
    await button("Save and start").click()
    await page.locator('.pf-screen .wire[data-state="forwarding"]').waitFor()
    const textSwitch = page.locator(".pf-text-switch:enabled")
    const rangeCount = page.getByRole("group", { name: "Remote port range" }).locator("b").first()
    const liveCount = page.locator('.pf-filters-line [data-state="forwarding"] b')
    assert.equal(await textSwitch.innerText(), "Forwarding")
    assert.equal(await rangeCount.innerText(), "1")
    await textSwitch.click()
    await page.locator('.pf-text-switch:enabled[aria-checked="false"]').waitFor()
    assert.equal(await textSwitch.innerText(), "Stopped")
    assert.equal(await rangeCount.innerText(), "1")
    assert.equal(await liveCount.innerText(), "0")
    reservation.listen(localPort, "127.0.0.1")
    await once(reservation, "listening")
    await new Promise(resolve => reservation.close(resolve))
    await textSwitch.press("Space")
    await page.locator('.pf-text-switch:enabled[aria-checked="true"]').waitFor()
    assert.equal(await rangeCount.innerText(), "1")
    assert.equal(await liveCount.innerText(), "1")
    const detailSearch = page.locator(".bay-toolbar input[type=search]")
    await detailSearch.fill(String(remotePort))
    await page.locator('.pf-filters-line [data-state="stopped"]').click()
    await page.locator(".match-target").click()
    assert.equal(await detailSearch.inputValue(), String(remotePort))
    await textSwitch.waitFor()
    await page.locator('.pf-filters-line [data-state="all"]').click()
    await button("Scan remote services").click()
    await picker.getByRole("button", { name: "Rescan" }).and(page.locator(":enabled")).waitFor()
    const targetRow = picker.getByRole("row").filter({ has: page.getByText(String(remotePort), { exact: true }) })
    assert.equal(await targetRow.count(), 0)
    const serviceSearch = picker.getByRole("searchbox")
    assert.equal(await serviceSearch.inputValue(), String(remotePort))
    await picker.locator(".svc-reveal").click()
    assert.equal(await picker.getByRole("checkbox", { name: "Show all ports" }).isChecked(), true)
    await picker.locator(".svc-search").getByRole("button", { name: "Clear" }).click()
    assert.equal(await serviceSearch.inputValue(), "")
    await targetRow.locator('[role=switch]:enabled[aria-checked=true]').click()
    await targetRow.locator('[role=switch]:enabled[aria-checked=false]').waitFor()
    assert.deepEqual(await switchSize(targetRow.getByRole('switch')), newSize)
    assert.equal(await rangeCount.innerText(), "1")
    assert.equal(await liveCount.innerText(), "0")
    await targetRow.getByRole("switch").press("Space")
    await targetRow.locator('[role=switch]:enabled[aria-checked=true]').waitFor()
    await picker.getByRole("button", { name: "Close" }).click()
    assert.equal(await rangeCount.innerText(), "1")
    assert.equal(await liveCount.innerText(), "1")
    assert.equal(await detailSearch.inputValue(), String(remotePort))
    await detailSearch.clear()
    const [rule] = await page.evaluate(id => window.rocker.ports.listForHost(id), profile.id)
    assert.equal(rule.runtime.status, "forwarding")
    assert.equal(rule.runtime.localPort, localPort)
    assert.equal(rule.runtime.remotePort, remotePort)
    lastForwardedAt = rule.profile.lastForwardedAt
    assert.ok(Number.isFinite(Date.parse(lastForwardedAt)))
    const checkForward = async () => {
      const result = await fetch(`http://127.0.0.1:${localPort}`, { signal: AbortSignal.timeout(5000), headers: { connection: "close" } })
      assert.equal(await result.text(), "rocker-loopback")
    }
    await checkForward()
    console.log("ROCKER_PF_TEXT_SWITCH=PASS release-port,keyboard-restart,configured-count,live-count,hidden-match,service-search-clear,service-picker-toggle,loopback")
    await page.locator('.pf-parent').click()
    await waitForBridge(() => page.evaluate(async () =>
      (await window.rocker.history.list()).filter(item => item.kind === 'pf' && item.endedAt).length >= 2
    ), 'two ended PF history entries')
    const history = await page.evaluate(async () => window.rocker.history.list())
    for (const kind of ['ssh', 'sftp', 'pf']) {
      const child = history.find(item => item.kind === kind)
      assert.ok(child && history.some(parent => parent.kind === 'connection' && parent.id === child.parentId && parent.hostId === child.hostId), kind)
    }
    assert.ok(history.some(item => item.kind === 'connection' && !item.endedAt))
    await page.locator('.pf-screen[data-mode="global"]').waitFor()
    await page.locator('.overview .wire[data-state="forwarding"]').waitFor()
    assert.equal(await page.locator('.overview .pf-text-switch').getAttribute('aria-checked'), 'true')
    assert.equal(await page.locator('.overview .wire-menu, .overview .power, .overview .route-state').count(), 0)
    assert.equal(await page.locator('.pf-screen .scan, .service-picker').count(), 0)
    assert.equal(await page.locator('.overview .destination code').textContent(), String(remotePort))
    await checkForward()
    // The headless Linux backend cannot display native dialogs. Decline once, then accept.
    await page.evaluate(() => {
      const native = window.confirm
      window.fixturePrompts = []
      window.confirm = message => {
        window.fixturePrompts.push(message)
        if (window.fixturePrompts.length === 1) return false
        window.confirm = native
        return true
      }
    })
    await menu(firstSsh, "Close")
    await page.waitForFunction(() => window.fixturePrompts.length === 1)
    assert.equal(await firstSsh.count(), 1)
    await checkForward()
    await menu(firstSsh, "Close")
    await firstSsh.waitFor({ state: "detached" })
    const confirmations = await page.evaluate(() => window.fixturePrompts)
    assert.equal(confirmations.length, 2)
    for (const text of confirmations) assert.match(text, /Port Forwarding/)
    await checkForward()
    await button("SFTP Fixture").click()
    assert.equal(await hidden.isChecked(), true)
    assert.equal(await verify.isChecked(), true)
    await secondSsh.click()
    assert.equal(await page.locator(".xterm:visible .xterm-rows").evaluate(rows => rows.textContent.includes("ROCKER_SECOND")), true)
    await menu(secondSsh, "Show SFTP")
    await location.filter({ hasText: /^tmp$/ }).waitFor()
    await menu(secondSsh, "Close SFTP")
    await button("Open SFTP").waitFor()
    await checkForward()
    const [other] = await Promise.all([
      app.waitForEvent("window", { timeout: 10000 }), menu(secondSsh, "Duplicate in a new window")
    ])
    other.on("pageerror", error => errors.push(error.name))
    await other.waitForFunction(() => window.rocker !== undefined, undefined, { timeout: 10000 })
    await waitForSshHistory(other, 2)
    await checkTerminal(other, "WINDOW")
    await app.evaluate(({ app }) => { globalThis.cancelNextQuit = true; app.quit() })
    await page.waitForFunction(() => window.rocker !== undefined)
    const prompt = await app.evaluate(async () => {
      for (let i = 0; i < 100 && !globalThis.rockerQuitPrompts.length; i++) await new Promise(r => setTimeout(r, 20))
      return globalThis.rockerQuitPrompts.at(-1)
    })
    assert.match(prompt.detail, /SSH \(2\)/)
    assert.match(prompt.detail, /Port Forwarding \(1\)/)
    assert.ok(prompt.detail.includes(`${localPort} → ${remotePort}`))
    assert.doesNotMatch(prompt.detail, /SFTP/)
    await checkTerminal(other, "CANCELLED_QUIT")
    await checkForward()
    const blocked = await other.evaluate(async id => {
      try { await window.rocker.ports.removeProfile(id); return false }
      catch (error) { return error.message.includes("another window") }
    }, rule.profile.id)
    assert.equal(blocked, true)
    await other.close()
    await checkTerminal(page, "SURVIVES")
    await checkForward()
    const savedActivity = () => page.evaluate(async id => (await window.rocker.ports.listForHost(id))[0].profile.lastForwardedAt, profile.id)
    const restart = () => page.evaluate(id => window.rocker.ports.startProfile(id), rule.profile.id)
    await restart()
    assert.equal(await savedActivity(), lastForwardedAt, "An already active listener must not reorder the overview")
    await page.evaluate(id => window.rocker.ports.stop(id), rule.runtime.id)
    reservation.listen(localPort, "127.0.0.1")
    await once(reservation, "listening")
    try {
      await assert.rejects(restart(), /LOCAL_PORT_IN_USE/)
      assert.equal(await savedActivity(), lastForwardedAt, "Failed activation must not reorder the overview")
    } finally {
      await new Promise(resolve => reservation.close(resolve))
    }
    const resumed = await restart()
    const resumedAt = await savedActivity()
    assert.ok(Date.parse(resumedAt) > Date.parse(lastForwardedAt))
    lastForwardedAt = resumedAt
    await checkForward()
    await page.evaluate(id => window.rocker.ports.stop(id), resumed.id)
    await page.evaluate(id => window.rocker.settings.update({ hostThemeOverrides: { [id]: 'forest', retired:'dracula' } }), profile.id)
    assert.deepEqual(errors, [])
  } finally {
    target.close()
    challenge.close()
    await app.close()
  }

  const reopened = await launch()
  try {
    await reopened.page.getByRole("button", { name: `Fixture, SSH, ${username}` }).waitFor()
    assert.deepEqual(await reopened.page.evaluate(async () => (await window.rocker.settings.get()).hostThemeOverrides), { [profile.id]:'forest' })
    console.log("ROCKER_HOST_THEME=PASS ipc,restart")
    assert.equal(await reopened.page.locator(".terminal-connection-overlay, [data-session-id]").count(), 0)
    assert.equal(await reopened.page.evaluate(async () => (await window.rocker.ports.list()).length), 0)
    const saved = await reopened.page.evaluate(id => window.rocker.ports.listForHost(id), profile.id)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].profile.lastForwardedAt, lastForwardedAt)
    assert.equal(await reopened.page.evaluate(async () => (await window.rocker.hostKeys.list()).entries.length), 2)
    assert.equal(await reopened.page.evaluate(async () => (await window.rocker.credentials.protectionStatus()).vaultState), "locked")
    await reopened.page.evaluate(password => window.rocker.credentials.unlockVault(password), vaultPassword)
    const result = await reopened.page.evaluate(id => window.rocker.hosts.testConnection(id), profile.id)
    assert.equal(result.status, "reachable", result.reason)
    const direct = reopened.page
    const inventory = join(directory, 'inventory.csv')
    await writeFile(inventory, 'Label\tHostname/IP\tUsername\tPort\tPassword\nFixture\tnode.example\tops\t70000\timport-fixture-only')
    await reopened.app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, inventory)
    await direct.getByRole('button', { name: 'Import Hosts' }).click()
    await direct.getByRole('button', { name: 'Choose file' }).click()
    await direct.getByText('TSV', { exact: true }).waitFor()
    const importPort = direct.getByLabel('Port · Line 2')
    await importPort.fill('2222')
    await importPort.press('Enter')
    await direct.getByRole('button', { name: /Rename all duplicates/ }).click()
    await direct.getByLabel(/Include passwords/).check()
    await direct.getByRole('button', { name: 'Import 1 host' }).click()
    await direct.getByRole('button', { name: 'Confirm import' }).click()
    await direct.getByRole('button', { name: 'Fixture (1), SSH, ops' }).waitFor()
    const imported = await direct.evaluate(async () => (await window.rocker.hosts.list()).find(h => h.name === 'Fixture (1)'))
    assert.equal(imported.port, 2222)
    assert.equal(await direct.evaluate(id => window.rocker.identities.hasPassword(id), imported.id), true)
    for (const file of ['rocker.json', 'vault.json']) assert.ok(!(await readFile(join(userData, file), 'utf8')).includes('import-fixture-only'))
    await direct.evaluate(id => window.rocker.hosts.remove(id), imported.id)
    console.log('ROCKER_HOST_IMPORT=PASS tsv,edit,rename,confirm,vault')
    // Keep the trusted endpoint but make the fixture account a new target.
    await direct.evaluate(async () => {
      for (const host of await window.rocker.hosts.list()) await window.rocker.hosts.save({ profile: { ...host, username:'other' } })
    })
    await direct.reload()
    await direct.getByRole('button',{ name:'Fixture, SSH, other' }).waitFor()
    await direct.getByPlaceholder("Find a host or ssh user@hostname").fill(`ssh ${username}@127.0.0.1 -p ${port}`)
    await direct.getByRole("button", { name: "Connect", exact: true }).click()
    assert.equal(await direct.getByLabel("Password", { exact: true }).isEnabled(), true)
    // Only the OS chooser is stubbed. The main process parses the real loopback key.
    await reopened.app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, plainIdentity)
    await direct.evaluate(async () => {
      const path = await window.rocker.hosts.chooseIdentityFile()
      await window.rocker.identities.save({ label: 'Loopback key', path })
    })
    await direct.getByRole('button', { name: 'Set a key' }).click()
    await direct.getByRole('button', { name: /Loopback key/ }).click()
    assert.equal(await direct.getByLabel("Password", { exact: true }).isEnabled(), true)
    await direct.getByRole("button", { name: "Connect and save" }).click()
    await checkTerminal(direct, "FIRST_LOGIN")
    await waitForBridge(() => direct.evaluate(async port =>
      (await window.rocker.hosts.list()).some(h => h.name === `127.0.0.1:${port}`)
    , port), 'saved first-login host')
    const [key] = await direct.evaluate(() => window.rocker.identities.list())
    assert.deepEqual(key.hosts, [`127.0.0.1:${port}`])
    assert.equal('path' in key, false)
    console.log("ROCKER_FIRST_LOGIN=PASS real-pty,saved-host,named-key,multi-window-quit-cancel")
  } finally {
    await reopened.app.close()
  }
  assert.ok((await diagnostics()).some(event => event.action === "open-requested" && event.details.source === "direct"))
  console.log("ROCKER_ELECTRON_LOCAL=PASS first-launch,stale-workspace,direct-login,key-only,keyboard-auth,key-plus-code,Escape,Vault,probe,PF-scan-without-PTY,two-PTY,xterm-IO,SFTP-home,OSC7-per-PTY,SHA256-option,PF-discover-save-start,PF-page-close,PF-close-confirm-stub,PF-owner-guard,PF-overview-recency,duplicate-window,cold-restart,saved-rule,Trust,Vault-unlock")
}
