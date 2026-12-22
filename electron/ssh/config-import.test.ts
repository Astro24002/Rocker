import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { readConfigTree } from "./config-files"
import { resolveAgent } from "./agent-resolver"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parseOpenSSHConfig, previewOpenSSHConfig } from "./config-import"

const fixture = [
  "Host dev1 dev2 prod",
  "  HostName %h.example.test",
  "Host dev? !dev2",
  "  Port=2201 # custom",
  "Host *",
  "  User deploy",
  "  Port 2202"
].join("\n")

describe("OpenSSH config evaluator", () => {
  it("imports ordered include globs with scoped defaults, explicit jump overrides and nested routes", async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), "rocker-includes-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const ssh = join(dir, ".ssh")
    await mkdir(ssh)
    const config = join(ssh, "config")
    await writeFile(config, "Host edge\nHostName gateway.example\nHost app\n Include *.conf\n ProxyJump jump@edge:2200,[::1]:2222\nHost other\nPort 3000")
    await writeFile(join(ssh, "b.conf"), "Port 22\n")
    await writeFile(join(ssh, "a.conf"), "Port 2223\nUser deploy\n")
    const hosts = parseOpenSSHConfig(await readConfigTree(config, dir), dir, "tester")
    const app = hosts.find(h => h.name === "app")
    expect(app).toMatchObject({ port: 2223, username: "deploy" })
    expect(app?.ssh?.jumpHostIds?.map(id => hosts.find(h => h.id === id))).toMatchObject([
      { username: "jump", host: "gateway.example", port: 2200 }, { host: "::1", port: 2222 }
    ])
    expect(hosts.find(h => h.name === "other")).toMatchObject({ username: "tester", port: 3000 })
    await writeFile(config, "Include config")
    await expect(readConfigTree(config, dir)).rejects.toThrow("include")
    await writeFile(config, "Include ../outside")
    await writeFile(join(dir, "outside"), "Host outside")
    await expect(readConfigTree(config, dir)).rejects.toThrow("include")
    if (process.platform !== "win32") {
      await symlink(join(dir, "outside"), join(ssh, "escape"))
      await writeFile(config, "Include escape")
      await expect(readConfigTree(config, dir)).rejects.toThrow("include")
    }
  })

  it("selects a system agent without replacing an explicitly selected source", async () => {
    const pipe = "\\\\.\\pipe\\openssh-ssh-agent"
    expect(await resolveAgent("auto", "", "win32", async () => true)).toBe(pipe)
    expect(await resolveAgent("auto", "", "win32", async () => false)).toBe("pageant")
    expect(await resolveAgent("openssh", "", "win32", async () => false)).toBe(pipe)
    expect(await resolveAgent("pageant", "/tmp/socket", "linux")).toBeUndefined()
    expect(await resolveAgent("auto", "/tmp/socket", "darwin")).toBe("/tmp/socket")
  })

  it.each(["Host a\nProxyJump b\nHost b\nProxyJump a", "Host a\nProxyJump b,c,d,e", "Host a\nProxyJump x,x"])("blocks invalid jump graphs", config => {
    expect(() => parseOpenSSHConfig(config)).toThrow("route")
  })
  it("evaluates explicit aliases, wildcard defaults, exclusions and first values", () => {
    expect(parseOpenSSHConfig(fixture)).toMatchObject([
      { name: "dev1", host: "dev1.example.test", username: "deploy", port: 2201 },
      { name: "dev2", host: "dev2.example.test", username: "deploy", port: 2202 },
      { name: "prod", host: "prod.example.test", username: "deploy", port: 2202 }
    ])
  })

  it.skipIf(spawnSync("ssh", ["-V"]).error !== undefined)("agrees with ssh -G on an offline fixture", async ({ onTestFinished }) => {
    const dir = await mkdtemp(join(tmpdir(), "rocker-ssh-diff-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, "config")
    await writeFile(path, fixture)
    for (const profile of parseOpenSSHConfig(fixture)) {
      const result = spawnSync("ssh", ["-G", "-F", path, profile.name], { encoding: "utf8" })
      expect(result.status, result.stderr).toBe(0)
      const lines = result.stdout.split(/\r?\n/)
      expect(lines).toEqual(expect.arrayContaining(["user " + profile.username, "hostname " + profile.host, "port " + profile.port]))
    }
  })

  it("keeps quoted paths and expands tokens after applying defaults", () => {
    const result = previewOpenSSHConfig('user=alice\r\nHost box\r\n IdentityFile "~/.ssh/中文 # %r %n %p %%"\r\nAddKeysToAgent yes', "/home/test")
    expect(result.skipsAddKeysToAgent).toBe(true)
    expect(result.profiles[0].identityFile).toBe(join("/home/test", ".ssh/中文 # alice box 22 %"))
  })

  it.each(["ProxyJump blocked", "ProxyCommand secret", "Port 0", "Port 65536", "Port 0x16", "User %x", "Match all",
    "Include secret", "IdentityFile none", "IdentityFile ~other/key", "StrictHostKeyChecking no", "IdentityFile \"invalid",
    "IdentityFile ~/.ssh/key\nIdentityFile ~/.ssh/key2"])("refuses unsupported or ambiguous configuration %s", directive => {
      expect(() => parseOpenSSHConfig("Host safe\nHost blocked\n" + directive)).toThrow(/SSH config .* at line [34]/)
    })
})
