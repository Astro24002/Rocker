import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { HostMutationJournal } from "./host-mutation-journal"
import { HostStore } from "./host-store"

describe("host change recovery", () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "rocker-host-recovery-")) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it("recovers all stores when the writer exits before committing a deletion", async () => {
    const files = ["rocker.json", "forwarding.json", "credentials.json"]
    const readStores = () => Promise.all(files.map(file => readFile(join(root, file), "utf8")))
    for (const file of files) await writeFile(join(root, file), `fixture:${file}`)
    const before = await readStores()
    const writer = spawnSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "--eval", `
      import { HostMutationJournal } from "./electron/storage/host-mutation-journal.ts"
      import { writeFile } from "node:fs/promises"
      import { join } from "node:path"
      const root = process.argv[1]
      await new HostMutationJournal(root).run(["credentials.json", "forwarding.json"], async () => {
        for (const file of process.argv.slice(2)) await writeFile(join(root, file), "partial")
        process.exit(77)
      })
    `, root, ...files], { timeout: 4000 })
    expect(writer.status, writer.stderr?.toString()).toBe(77)
    expect(await readStores()).toEqual(files.map(() => "partial"))
    await new HostMutationJournal(root).recover()
    expect(await readStores()).toEqual(before)
  })

  it("restores exact primary and backup bytes and removes newly created files on restart", async () => {
    const file = join(root, "rocker.json")
    const hosts = new HostStore(file)
    const host = { id: "fixture", name: "fixture", host: "127.0.0.1", username: "test", port: 22, authMethod: "password" as const, notes: "", favorite: false }
    await hosts.save(host)
    await hosts.save({ ...host, port: 2200 })
    const readBoth = () => Promise.all([readFile(file), readFile(`${file}.bak`)])
    const before = await readBoth()
    const credentials = join(root, "credentials.json")
    const pending = join(root, ".host-change", "pending.json")
    const interrupted = new HostMutationJournal(root)
    // Leave the original operation suspended as at process exit; only a new instance recovers.
    await new Promise<void>((resolve, reject) => {
      void interrupted.run(["credentials.json"], async () => {
        await writeFile(credentials, "encrypted-fixture")
        await hosts.remove(host.id)
        resolve()
        await new Promise(() => undefined)
      }).catch(reject)
    })
    expect(await readFile(pending, "utf8")).not.toMatch(/fixture|127\.0\.0\.1|rocker\.json/)
    await new HostMutationJournal(root).recover()
    await new HostMutationJournal(root).recover()
    expect(await readBoth()).toEqual(before)
    await expect(readFile(credentials)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readFile(pending)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("fails closed on a damaged snapshot, verifies all files first and permits a repaired retry", async () => {
    const journal = new HostMutationJournal(root)
    const file = join(root, "rocker.json")
    const backup = join(root, ".host-change", "1.snapshot")
    await writeFile(file, "original")
    await writeFile(`${file}.bak`, "backup")
    await expect(journal.run([], async () => {
      await writeFile(file, "partial")
      await writeFile(backup, "damaged")
      throw new Error("injected")
    })).rejects.toThrow("recovery required")
    expect(() => journal.assertReady()).toThrow("recovery required")
    await expect(new HostMutationJournal(root).recover()).rejects.toThrow("incomplete")
    expect(await readFile(file, "utf8")).toBe("partial")
    await writeFile(backup, "backup")
    await journal.recover()
    journal.assertReady()
    expect(await readFile(file, "utf8")).toBe("original")
  })
})
