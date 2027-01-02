import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "vite"

// Source/JSON compatibility only. This never launches historical installers.
const references = ["v0.7.2", "v0.8.0", ...Array.from({ length: 9 }, (_, index) => `v0.8.1-rc.${index + 4}`), "v0.8.1", "v0.9.0"]
const repository = resolve(".")
const directory = await mkdtemp(join(tmpdir(), "rocker-storage-compatibility-"))
const results = []
const terminalDefaults = {
  copyOnSelect: true, brightBold: true, terminalType: 'xterm-256color', highlightKeywords: true,
  keywordColors: ['#ff7775','#f6ca59','#9ed56b','#65adff','#a598ff','#ee85b9'], detectHostOs: true, keepaliveSeconds: 15
}
const terminalEdits = { copyOnSelect: false, keepaliveSeconds: 0, terminalType: 'vt100', detectHostOs: false }
function withTerminal(snapshot, edits = {}) {
  return { ...snapshot, settings: { ...terminalDefaults, ...snapshot.settings, ...edits } }
}
try {
  for (const reference of references) {
    const commit = execFileSync("git", ["rev-parse", `${reference}^{commit}`], { cwd: repository, encoding: "utf8" }).trim()
    const source = join(directory, reference)
    await mkdir(source)
    const archive = execFileSync("git", ["archive", reference, "electron", "src/shared"], { cwd: repository, maxBuffer: 32 * 1024 * 1024 })
    execFileSync("tar", ["-xf", "-", "-C", source], { input: archive })
    const hasWorkbench = existsSync(join(source, "electron/workbench/profile-store.ts"))
    const previous = await loadStores(source, `${reference}-previous`, hasWorkbench)
    const current = await loadStores(repository, `${reference}-current`, false)
    const data = join(directory, `${reference}-data`)
    await mkdir(data)
    await previous.seed(data, reference === "v0.8.1-rc.4")
    const legacyFile = join(data, "workbenches.json")
    const legacyProfiles = hasWorkbench ? await readFile(legacyFile) : undefined
    const before = await previous.snapshot(data)
    assert.equal(before.workspace.windows[0].sessions.length, 3)
    const withSidebar = (snapshot, sidebarFontSize) => ({ ...snapshot, settings: { ...snapshot.settings, sidebarFontSize } })
    const migrated = structuredClone(before)
    migrated.settings.globalThemeId = 'forest'
    migrated.settings.hostThemeOverrides = {}
    assert.deepEqual(await current.snapshot(data), withTerminal(withSidebar(migrated, 14)), `${reference}: only retired themes and new defaults change`)
    assert.deepEqual(await previous.snapshot(data), before, `${reference}: reading retired themes leaves the file intact`)
    const backup = join(directory, `${reference}-backup`)
    await cp(data, backup, { recursive: true })
    await current.rewrite(data, true, terminalEdits)
    const after = await current.snapshot(data)
    const expected = structuredClone(migrated)
    expected.hosts[0].notes += " (upgraded)"
    // The upgrade writes 19px; both readers must see the new upper limit.
    expected.settings.terminalFontSize = 18
    expected.settings.locale = "en"
    expected.forwarding[0].name += " upgraded"
    expected.workspace.windows[0] = {
      workspaceId: before.workspace.windows[0].workspaceId,
      bounds: before.workspace.windows[0].bounds,
      maximized: false,
      sessions: []
    }
    assert.deepEqual(after, withTerminal(withSidebar(expected, 12), terminalEdits), `${reference}: upgrade clears runtime sessions and preserves configuration`)
    const supportsSidebar = Object.hasOwn(before.settings, "sidebarFontSize")
    // v0.9.0 understands the terminal edits; earlier writers drop these fields on rewrite.
    const rollback = reference === "v0.9.0" ? withTerminal(expected, terminalEdits) : expected
    assert.deepEqual(await previous.snapshot(data), supportsSidebar ? withSidebar(rollback, 12) : rollback, `${reference}: old readers must read current writes`)
    await previous.rewrite(data, false)
    assert.deepEqual(await current.snapshot(data), withTerminal(withSidebar(rollback, supportsSidebar ? 12 : 14)), `${reference}: old writes remain readable after rollback`)
    assert.deepEqual(await previous.snapshot(backup), before, `${reference}: independent backup remains unchanged`)
    await current.verifyImportRecovery(data, false)
    await current.verifyImportRecovery(data, true)
    await current.addGroupedHistory(data)
    const grouped = (await current.snapshot(data)).history
    assert.equal(grouped.filter(item => item.parentId === "transport-a").length, 3)
    const legacyHistory = (await previous.snapshot(data)).history
    assert.deepEqual(legacyHistory.map(item => item.id), grouped.map(item => item.id), `${reference}: older reader can load grouped history`)
    if (legacyProfiles) assert.deepEqual(await readFile(legacyFile), legacyProfiles, `${reference}: legacy profiles changed`)
    else assert.equal(existsSync(legacyFile), false)
    results.push({ reference, commit, verdict: "PASS", stores: 8,
      workbench: hasWorkbench ? "preserved byte-for-byte" : "not created",
      interruptedImport: "PASS", conflictingImport: "PASS" })
  }
  process.stdout.write(`ROCKER_STORAGE_COMPATIBILITY=${JSON.stringify({
    baseline: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8" }).trim(),
    currentSource: "working tree", platform: process.platform, node: process.version,
    layer: "historical-source-and-real-json", results
  })}\n`)
} finally {
  await rm(directory, { recursive: true, force: true })
}

async function loadStores(root, name, hasWorkbench) {
  const entry = join(directory, `${name}.ts`)
  const output = join(directory, name)
  const source = (path) => JSON.stringify(join(root, path))
  await writeFile(entry, `
import { join } from "node:path"
import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { HostStore } from ${source("electron/storage/host-store.ts")}
import { SettingsStore } from ${source("electron/storage/settings-store.ts")}
import { ForwardingProfileStore } from ${source("electron/storage/forwarding-profile-store.ts")}
import { JsonCredentialValueStore, JsonVaultStore } from ${source("electron/storage/credential-store.ts")}
import { HistoryStore } from ${source("electron/storage/history-store.ts")}
import { WorkspaceSnapshotStore } from ${source("electron/storage/workspace-store.ts")}
import { JsonHostKeyStore } from ${source("electron/ssh/host-key-store.ts")}
import { createVault, openVault } from ${source("electron/storage/vault-crypto.ts")}
import { ConfigImportJournalStore } from ${source("electron/storage/config-import-journal.ts")}
${hasWorkbench ? `import { WorkbenchProfileStore } from ${source("electron/workbench/profile-store.ts")}` : ""}

function stores(directory) {
  return {
    hosts: new HostStore(join(directory, "rocker.json")),
    settings: new SettingsStore(join(directory, "settings.json")),
    forwarding: new ForwardingProfileStore(join(directory, "forwarding.json")),
    credentials: new JsonCredentialValueStore(join(directory, "credentials.json")),
    vault: new JsonVaultStore(join(directory, "vault.json")),
    history: new HistoryStore(join(directory, "history.json")),
    workspace: new WorkspaceSnapshotStore(join(directory, "workspace.json"), 0),
    trust: new JsonHostKeyStore(join(directory, "host-keys.json")),
    ${hasWorkbench ? 'workbench: new WorkbenchProfileStore(join(directory, "workbenches.json"))' : ""}
  }
}

export async function seed(directory, includeLocal) {
  const s = stores(directory)
  await s.hosts.save({ id: "host-a", name: "G11", host: "fixture.example.test", port: 2222, username: "root", authMethod: "privateKey", identityFile: "/fixture/id_ed25519", favorite: true, notes: "fixture notes", charset: "gb18030", themeColor: "amber" })
  await s.settings.update({ locale: "zh-CN", terminalFont: "Consolas", terminalFontSize: 17, sidebarWidth: 260, globalThemeId: "paper", hostThemeOverrides: { "host-a": "dracula" }, hostSort: "recent", hostFavoritesOnly: true, connectionsTab: "trust", autoReconnect: false, connectionTimeout: 30 })
  await s.forwarding.save({ id: "pf-a", hostId: "host-a", name: "Web", description: "fixture rule", localAddress: "127.0.0.1", localPort: 18080, remoteAddress: "127.0.0.1", remotePort: 8080, autoStart: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" })
  await s.credentials.set("host-a:passphrase", "opaque-fixture-credential")
  await s.vault.set(await createVault("fixture-vault-password", { "host-a:password": "fixture-secret" }))
  await s.trust.trust("fixture.example.test", 2222, "a".repeat(64))
  await s.history.add({ id: "history-a", hostId: "host-a", connectedAt: "2026-01-01T00:00:00.000Z", durationMs: 1234, outcome: "disconnected" })
  s.workspace.saveWindow({
    workspaceId: "11111111-1111-4111-8111-111111111111", bounds: { x: 20, y: 30, width: 1280, height: 800 }, maximized: false,
    activeSessionId: "22222222-2222-4222-8222-222222222222",
    sessions: [
      { sessionId: "22222222-2222-4222-8222-222222222222", hostId: "host-a", label: "G11", cols: 80, rows: 24 },
      { sessionId: "33333333-3333-4333-8333-333333333333", hostId: "host-a", label: "G11 SFTP", kind: "sftp", path: "/home/root" },
      { sessionId: "44444444-4444-4444-8444-444444444444", hostId: "host-a", label: "G11 PF", kind: "pf", profileId: "pf-a", applicationProtocol: "http" }
    ], layout: { kind: "leaf", sessionId: "22222222-2222-4222-8222-222222222222" }
  })
  await s.workspace.flush()
  ${hasWorkbench ? `for (const source of includeLocal ? ["local", "remote", "cloud"] : ["remote", "cloud"]) await s.workbench.save({ id: source, name: source, source, cwd: "/fixture/project", executable: "codex", ...(source === "local" ? {} : { hostId: "host-a" }) })` : ""}
}

export async function addGroupedHistory(directory) {
  const { history } = stores(directory)
  const base = { hostId: "host-a", connectedAt: "2026-01-02T00:00:00.000Z", endedAt: "2026-01-02T00:00:01.000Z", durationMs: 1000, timingVersion: 1, outcome: "disconnected" }
  await history.add({ ...base, id: "transport-a", kind: "connection" })
  for (const kind of ["ssh", "sftp", "pf"]) await history.add({ ...base, id: kind, kind, parentId: "transport-a" })
}

export async function snapshot(directory) {
  const s = stores(directory)
  for (const [name, store] of Object.entries(s)) {
    const health = "loadWithStatus" in store ? await store.loadWithStatus({ consumeHealth: false })
      : "health" in store ? await store.health({ consumeHealth: false }) : undefined
    if (health) assert.equal(health.status, "ok", name + ": primary data must be readable without backup recovery")
  }
  const hosts = (await s.hosts.list()).map(h => Object.fromEntries(["id", "name", "host", "port", "username", "authMethod", "identityFile", "favorite", "notes", "charset", "themeColor", "publicKeyEnabled"].map(key => [key, h[key]])))
  const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  return {
    hosts, settings: await s.settings.get(), forwarding: await s.forwarding.list(),
    credentialDigest: digest(await s.credentials.entries()),
    vaultDigest: digest(await openVault("fixture-vault-password", await s.vault.get())),
    trust: await s.trust.entries(), trustAudit: await s.trust.auditEntries(),
    history: await s.history.list(), workspace: await s.workspace.load()
  }
}

export async function rewrite(directory, coldStart, terminalEdits = {}) {
  const s = stores(directory)
  for (const host of await s.hosts.list()) await s.hosts.save({ ...host, ...(coldStart ? { notes: host.notes + " (upgraded)" } : {}) })
  await s.settings.update({ ...await s.settings.get(), ...terminalEdits, ...(coldStart ? { terminalFontSize: 19, sidebarFontSize: 12, locale: "en" } : {}) })
  for (const rule of await s.forwarding.list()) await s.forwarding.save({ ...rule, ...(coldStart ? { name: rule.name + " upgraded" } : {}) })
  await s.credentials.replace(await s.credentials.entries())
  await s.vault.set(await s.vault.get())
  for (const key of await s.trust.entries()) await s.trust.trust(key.host, key.port, key.fingerprint)
  if (coldStart) await s.workspace.discardSessionRecords()
  else {
    for (const window of (await s.workspace.load()).windows) s.workspace.saveWindow(window)
    await s.workspace.flush()
  }
}

export async function verifyImportRecovery(directory, conflict) {
  const s = stores(directory)
  const originalHost = (await s.hosts.list())[0]
  const originalSettings = await s.settings.get()
  const originalRules = await s.forwarding.list()
  const fingerprint = await s.trust.get(originalHost.host, originalHost.port)
  const importedHost = { ...originalHost, name: "Imported G11" }
  const importedSettings = { ...originalSettings, terminalFontSize: 16 }
  const importedRules = originalRules.map(rule => ({ ...rule, remotePort: 9090 }))
  const replacement = "b".repeat(64)
  const file = join(directory, "config-import.json")
  const journal = new ConfigImportJournalStore(file)
  await journal.begin({
    version: 1, state: "pending",
    hosts: [{ kind: "restore-replaced", expected: importedHost, restore: originalHost }],
    settings: { expected: importedSettings, restore: originalSettings },
    hostKeys: [{ kind: "restore-replaced", host: originalHost.host, port: originalHost.port, expected: replacement, restore: fingerprint }],
    forwardingProfiles: { expected: importedRules, restore: originalRules }
  })
  await s.hosts.save(importedHost)
  await s.settings.update(importedSettings)
  assert.notEqual(importedSettings.terminalFontSize, originalSettings.terminalFontSize)
  assert.deepEqual(await s.settings.get(), importedSettings)
  await s.forwarding.replace(importedRules)
  await s.trust.replace(originalHost.host, originalHost.port, fingerprint, replacement)
  if (conflict) await s.hosts.save({ ...importedHost, notes: "User edit after interrupted import" })

  // New store instances model reading an interrupted transaction on restart.
  const restarted = stores(directory)
  const recovery = new ConfigImportJournalStore(file)
  const target = {
    listHosts: () => restarted.hosts.list(), saveHost: h => restarted.hosts.save(h), removeHost: id => restarted.hosts.remove(id),
    getSettings: () => restarted.settings.get(), updateSettings: settings => restarted.settings.update(settings),
    getHostKey: (host, port) => restarted.trust.get(host, port),
    replaceHostKey: (host, port, expected, replacement) => restarted.trust.replace(host, port, expected, replacement),
    removeHostKey: (host, port, expected) => restarted.trust.remove(host, port, expected),
    listForwardingProfiles: () => restarted.forwarding.list(), replaceForwardingProfiles: rules => restarted.forwarding.replace(rules)
  }
  if (conflict) {
    await assert.rejects(recovery.recover(target), /Pending configuration import recovery failed/)
    assert.equal((await restarted.hosts.list())[0].notes, "User edit after interrupted import")
    assert.equal(JSON.parse(await readFile(file, "utf8")).journal.state, "pending")
    assert.deepEqual(await restarted.settings.get(), originalSettings)
    assert.deepEqual(await restarted.forwarding.list(), originalRules)
    assert.equal(await restarted.trust.get(originalHost.host, originalHost.port), fingerprint)
    // Resolve only this synthetic conflict and retry the remaining rollback.
    await restarted.hosts.save(importedHost)
  }
  await recovery.recover(target)
  assert.deepEqual((await restarted.hosts.list())[0], originalHost)
  assert.deepEqual(await restarted.settings.get(), originalSettings)
  assert.deepEqual(await restarted.forwarding.list(), originalRules)
  assert.equal(await restarted.trust.get(originalHost.host, originalHost.port), fingerprint)
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {})
  const audit = await restarted.trust.auditEntries()
  await recovery.recover(target)
  assert.deepEqual(await restarted.trust.auditEntries(), audit)
}
`, "utf8")
  await build({ configFile: false, logLevel: "error", build: { ssr: entry, outDir: output, emptyOutDir: false, rollupOptions: { output: { entryFileNames: "stores.mjs" } } } })
  return import(pathToFileURL(join(output, "stores.mjs")).href)
}
