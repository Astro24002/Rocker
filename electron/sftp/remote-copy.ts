import { posix } from "node:path"
import type { SFTPWrapper, Stats } from "ssh2"
import { sftpOperation } from "./sftp-operation"
import { remoteVersion, type FileVersion } from "./file-commit"

export async function entryType(sftp: SFTPWrapper, path: string, signal: AbortSignal) {
  const stats = await sftpOperation<Stats>(sftp, signal, done => sftp.lstat(path, done))
  if (stats.isFile()) return "file"
  if (stats.isDirectory()) return "directory"
  throw new Error("Cannot copy symbolic links or special files")
}

export function copyTimestamp(date: Date): string {
  return [date.getFullYear() % 100, date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(value => String(value).padStart(2, "0")).join("")
}

export async function suggestCopyName(name: string, directory: boolean, exists: (name: string) => Promise<boolean>) {
  const ext = directory ? "" : posix.extname(name)
  const base = name.slice(0, name.length - ext.length)
  const stem = base.replace(/_copy(?:_\d+)?$/, "") || base
  for (let i = 1; i <= 100; i++) {
    const suffix = i === 1 ? "_copy" : i === 100 ? "_v" + copyTimestamp(new Date()) : "_copy_" + i
    const candidate = stem + suffix + ext
    if (!await exists(candidate)) return candidate
  }
  throw new Error("No copy name available")
}

// Issue reads only as fast as the destination acknowledges them. Never buffer a whole file.
export async function relayBytes(
  source: SFTPWrapper, target: SFTPWrapper, from: string, temporary: string, expected: FileVersion,
  signal: AbortSignal, progress: (bytes: number) => void
) {
  const size = expected.size
  if (!expected.regular || !Number.isSafeInteger(size) || size < 0) throw new Error("Invalid remote file")
  const input = await sftpOperation<Buffer>(source, signal, done => source.open(from, "r", done))
  try {
    const output = await sftpOperation<Buffer>(target, signal, done => target.open(temporary, "r+", done))
    try {
      const buffer = Buffer.alloc(64 * 1024)
      for (let offset = 0; offset < size;) {
        const length = Math.min(buffer.length, size - offset)
        const count = await sftpOperation<number>(source, signal, done =>
          source.read(input, buffer, 0, length, offset, (err, n) => done(err, n)))
        if (!Number.isSafeInteger(count) || count <= 0 || count > length) throw new Error("Unexpected remote read length")
        await sftpOperation<void>(target, signal, done =>
          target.write(output, buffer, 0, count, offset, err => done(err, undefined)))
        offset += count
        progress(offset)
      }
    } finally {
      if (!signal.aborted) await sftpOperation<void>(target, signal, done => target.close(output, err => done(err, undefined)))
    }
  } finally {
    if (!signal.aborted) await sftpOperation<void>(source, signal, done => source.close(input, err => done(err, undefined)))
  }
  const after = await remoteVersion(source, from, signal)
  if (!after?.regular || after.size !== size || after.mtime !== expected.mtime) throw new Error("Remote source changed during copy")
}

export async function makeDirectory(sftp: SFTPWrapper, path: string, signal: AbortSignal) {
  await sftpOperation<void>(sftp, signal, done => sftp.mkdir(path, { mode: 0o700 }, err => done(err, undefined)))
}

// Only remove paths created by this attempt, never enumerate and delete an existing tree.
export async function discardStage(sftp: SFTPWrapper, paths: { path: string; directory: boolean }[], signal: AbortSignal) {
  for (const { path, directory } of paths.reverse()) {
    if (signal.aborted) return
    await sftpOperation<void>(sftp, signal, done => {
      const finish = (err?: Error | null) => done(err, undefined)
      if (directory) sftp.rmdir(path, finish)
      else sftp.unlink(path, finish)
    }).catch(() => undefined)
  }
}
