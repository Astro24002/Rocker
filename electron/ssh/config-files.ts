import { open, readdir, realpath, stat } from "node:fs/promises"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { ConfigImportError, type Directive, matches, maxConfigBytes, tokenize } from "./config-import"

export async function readConfig(path: string): Promise<string> {
  if (!(await stat(path)).isFile()) throw new ConfigImportError(1, 'size')
  const file = await open(path, "r")
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxConfigBytes) throw new ConfigImportError(1, "size")
    const data = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw new Error("SSH config changed")
    try { return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, offset)) }
    catch { throw new ConfigImportError(1, 'encoding') }
  } finally {
    await file.close()
  }
}

export async function readConfigTree(path: string, home = homedir()): Promise<Directive[]> {
  return (await readConfigSnapshot(path, home)).source
}

export async function readConfigSnapshot(path: string, home = homedir()) {
  const hash = createHash("sha256")
  const root = await realpath(path)
  const ssh = join(home, ".ssh")
  const roots = [dirname(root), await realpath(ssh).catch(() => ssh)]
  const stack = new Set<string>()
  const result: Directive[] = []
  let count = 0, bytes = 0
  function allowed(file: string): boolean {
    return roots.some(base => {
      const suffix = relative(base, file)
      return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep)
    })
  }
  async function visit(file: string, from: number): Promise<void> {
    const canonical = await realpath(file)
    if (!allowed(canonical) || stack.has(canonical) || stack.size > 8 || ++count > 128 || !(await stat(canonical)).isFile()) {
      throw new ConfigImportError(from, "include")
    }
    const text = await readConfig(canonical)
    hash.update(JSON.stringify([canonical, text]))
    bytes += Buffer.byteLength(text)
    if (bytes > maxConfigBytes) throw new ConfigImportError(from, "size")
    stack.add(canonical)
    for (const [i, raw] of text.split(/\r?\n/).entries()) {
      const entry = tokenize(raw, i + 1)
      if (!entry) continue
      if (entry.key !== "include") { result.push(entry); continue }
      for (const value of entry.values) {
        try {
          if (/[%$\[\]{}]/.test(value) || /^~[^/]/.test(value)) throw new Error()
          const requested = value.startsWith("~/") ? resolve(home, value.slice(2)) : resolve(ssh, value)
          if (!allowed(requested) || /[*?]/.test(dirname(requested))) throw new Error()
          const folder = await realpath(dirname(requested))
          if (!allowed(folder)) throw new Error()
          const pattern = basename(requested)
          const files = /[*?]/.test(pattern)
            ? (await readdir(folder)).filter(name => (pattern.startsWith(".") || !name.startsWith(".")) && matches(pattern, name)).sort()
            : [pattern]
          for (const name of files) {
            result.push({ key: "include-start", line: entry.line, values: [] })
            await visit(join(folder, name), entry.line)
            result.push({ key: "include-end", line: entry.line, values: [] })
          }
        } catch (error) {
          if (error instanceof ConfigImportError) throw error
          throw new ConfigImportError(entry.line, "include")
        }
      }
    }
    stack.delete(canonical)
  }
  await visit(root, 1)
  return { source: result, digest: hash.digest("hex") }
}
