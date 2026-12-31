// Local Linux smoke test. Use synthetic files and a disposable Wine registry,
// never the host's installed app, credentials, or release output directory.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

assert.equal(process.platform, 'linux')
assert.equal(process.arch, 'x64')
assert.ok(process.env.DISPLAY, 'Run under Xvfb')
const temp = mkdtempSync(join(tmpdir(), 'rocker-installer-'))
const prefix = join(temp, 'wine')
const fixture = join(temp, 'fixture')
const version = '0.9.0-rc.10'
const guid = '47cc42ef-5ceb-5d56-8b45-011cd74e9bac'
const uninstall = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid
const user = 'HKCU\\Software\\' + guid
const machine = 'HKLM\\Software\\' + guid
const env = {
  ...process.env, WINEPREFIX: prefix, HOME: temp, USE_SYSTEM_WINE: 'true',
  // Wine's PowerShell stub returns success even for "exit 1". Exercise the
  // builder's tasklist fallback instead of reporting a phantom running app.
  WINEDLLOVERRIDES: 'mscoree,mshtml,powershell.exe=d', WINEDEBUG: '-all',
  CSC_IDENTITY_AUTO_DISCOVERY: 'false'
}

function run(command, args, expected = 0) {
  const result = spawnSync(command, args, { env, encoding: 'utf8', timeout: 120_000 })
  if (result.error) throw result.error
  // A POSIX process status carries the low byte of the Windows exit code.
  assert.equal(result.status, expected & 255, [command, ...args, result.stdout, result.stderr].join(' '))
  return result.stdout
}

function build(name, architectures) {
  const output = join(temp, name)
  run('node_modules/.bin/electron-builder', [
    '--config', 'electron-builder.yml', '--win', 'nsis', ...architectures,
    '--prepackaged', fixture, '-c.directories.output=' + output,
    '-c.extraMetadata.version=' + version, '--publish', 'never'
  ])
  return arch => join(output, 'Rocker-v' + version + '-' + arch + '.exe')
}

function reg(args, expected) {
  return run('wine', ['reg', ...args, '/reg:64'], expected)
}

try {
  mkdirSync(prefix)
  assert.equal(spawnSync('wineserver', ['-p300'], { env, stdio: 'ignore' }).status, 0)
  // Background services spawned at prefix creation must not inherit test pipes.
  assert.equal(spawnSync('wine', ['cmd', '/c', 'ver'], { env, stdio: 'ignore', timeout: 90_000 }).status, 0)
  mkdirSync(join(fixture, 'resources'), { recursive: true })
  writeFileSync(join(fixture, 'rocker.exe'), 'fixture')
  const incomplete = build('missing-asar', ['--x64'])
  writeFileSync(join(fixture, 'resources/app.asar'), 'fixture')
  const installer = build('complete', ['--x64', '--arm64'])
  const setup = (expected, ...args) => run('wine', [installer('x64'), '/S', ...args], expected)
  const setVersion = value => reg(['add', uninstall, '/v', 'DisplayVersion', '/d', value, '/f'])
  const destination = 'C:\\Test Apps\\Rocker'
  const folder = join(prefix, 'drive_c/Test Apps/Rocker')
  const exe = join(folder, 'rocker.exe')
  const asar = join(folder, 'resources/app.asar')

  run('wine', [installer('arm64'), '/S'], 1633)
  run('wine', [incomplete('x64'), '/S', '/D=C:\\Incomplete\\Rocker'], 1603)
  assert.ok(!existsSync(join(prefix, 'drive_c/Incomplete/Rocker/Uninstall rocker.exe')))
  reg(['query', user], 1)
  reg(['query', uninstall], 1)
  console.log('PASS wrong architecture and missing payload')

  setup(1603, '/D=C:\\Test Apps')
  setup(0, '/D=' + destination)
  assert.ok(reg(['query', user, '/v', 'InstallLocation']).includes(destination))
  writeFileSync(exe, 'preserve')
  setup(0)
  assert.equal(readFileSync(exe, 'utf8'), 'preserve')
  setup(1603, '/allusers')
  setup(1603, '--allusers')
  setup(1603, '/D=C:\\Other\\Rocker')
  reg(['add', machine, '/v', 'InstallLocation', '/d', 'C:\\Other\\Rocker', '/f'])
  setup(1603)
  reg(['delete', machine, '/f'])
  renameSync(folder, folder + '-offline')
  setup(1603)
  renameSync(folder + '-offline', folder)
  console.log('PASS same version, locked location and scope, conflict and missing folder')

  for (const newer of ['0.9.0-rc.11', '0.9.0', '0.10.0']) {
    setVersion(newer)
    setup(1638)
  }
  setVersion('invalid')
  setup(1603)
  assert.equal(readFileSync(exe, 'utf8'), 'preserve')
  setVersion('0.9.0-rc.9')
  setup(0)
  assert.ok(reg(['query', uninstall, '/v', 'DisplayVersion']).includes(version))
  assert.equal(readFileSync(exe, 'utf8'), 'fixture')
  console.log('PASS RC ordering, stable precedence, malformed version and upgrade')

  rmSync(exe)
  rmSync(join(folder, 'resources'), { recursive: true })
  setup(0)
  assert.equal(readFileSync(exe, 'utf8'), 'fixture')
  assert.equal(readFileSync(asar, 'utf8'), 'fixture')
  writeFileSync(asar, '')
  setup(0)
  assert.equal(readFileSync(asar, 'utf8'), 'fixture')
  console.log('PASS uninstaller-only and empty resource repair')

  run('wine', [join(folder, 'Uninstall rocker.exe'), '/S', '/currentuser', '/KEEP_APP_DATA', '_?=' + destination])
  reg(['query', user], 1)
  setup(0, '/allusers')
  const machineUninstall = uninstall.replace('HKCU', 'HKLM')
  assert.ok(reg(['query', machine, '/v', 'InstallLocation']).includes('C:\\Program Files\\Rocker'))
  reg(['add', machineUninstall, '/v', 'DisplayVersion', '/d', '0.8.1', '/f'])
  setup(1603, '/currentuser')
  setup(0)
  assert.ok(reg(['query', machineUninstall, '/v', 'DisplayVersion']).includes(version))
  reg(['query', user], 1)
  console.log('PASS all-users default location and in-place upgrade')
} finally {
  spawnSync('wineserver', ['-k'], { env, timeout: 10_000 })
  rmSync(temp, { force: true, recursive: true })
}
