import { randomUUID } from "node:crypto"
import { chmod, link, lstat, open, rename, unlink } from "node:fs/promises"
import { dirname, join, posix } from "node:path"
import type { SFTPWrapper, Stats } from "ssh2"
import { sftpOperation } from "./sftp-operation"

interface FileCommit {
  signal: AbortSignal
  overwrite: boolean
  confirmedTarget?: FileVersion
  size: number
  write(temporaryPath: string): Promise<void>
}

export interface FileVersion {
  regular: boolean
  size: number
  mode: number
  mtime: number
  inode?: number
}

function checkTarget(previous: FileVersion | undefined, current: FileVersion | undefined, overwrite: boolean): void {
  if ((previous && !previous.regular) || (current && !current.regular)) throw new Error("Destination must be a regular file")
  if ((!overwrite && current) || Boolean(previous) !== Boolean(current) ||
      (previous && ![previous.size, previous.mode, previous.mtime].every(Number.isFinite)) ||
      previous?.mtime !== current?.mtime || previous?.inode !== current?.inode ||
      previous?.size !== current?.size || previous?.mode !== current?.mode) {
    throw new Error("Destination changed. Select the file again to confirm replacement.")
  }
}

function checkLength(file: FileVersion | undefined, size: number): asserts file is FileVersion {
  if (!file?.regular || !Number.isSafeInteger(size) || size < 0 || file.size !== size) {
    throw new Error("Transferred file size does not match the source")
  }
}

export async function localVersion(path: string): Promise<FileVersion | undefined> {
  try {
    const file = await lstat(path)
    return { regular: file.isFile(), size: file.size, mode: file.mode, mtime: file.mtimeMs, inode: file.ino }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  }
}

export async function commitDownload(path: string, options: FileCommit): Promise<FileVersion> {
  const { signal, size, overwrite, write } = options
  const original = await localVersion(path)
  checkTarget(options.confirmedTarget ?? original, original, overwrite)
  signal.throwIfAborted()
  const temporary = join(dirname(path), ".rocker-" + randomUUID() + ".part")
  const handle = await open(temporary, "wx", 0o600)
  let renamed = false
  try {
    await handle.close()
    signal.throwIfAborted()
    await write(temporary)
    if (original) await chmod(temporary, original.mode & 0o777)
    const written = await localVersion(temporary)
    checkLength(written, size)
    checkTarget(original, await localVersion(path), overwrite)
    signal.throwIfAborted()
    if (original) {
      await rename(temporary, path)
      renamed = true
    } else {
      // link publishes exclusively, even if a different writer won the race.
      await link(temporary, path)
    }
    return written
  } finally {
    if (!renamed) await unlink(temporary).catch(() => undefined)
  }
}

export async function remoteVersion(sftp: SFTPWrapper, path: string, signal: AbortSignal): Promise<FileVersion | undefined> {
  try {
    const file = await sftpOperation<Stats>(sftp, signal, done => sftp.lstat(path, done))
    return { regular: file.isFile(), size: file.size, mode: file.mode, mtime: file.mtime }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 2) return
    throw error
  }
}

export async function verifyCommittedFile(
  sftp: SFTPWrapper, signal: AbortSignal, destination: string, remote: boolean, previous: FileVersion
): Promise<void> {
  const current = remote ? await remoteVersion(sftp, destination, signal) : await localVersion(destination)
  if (!Number.isFinite(previous.mtime)) throw new Error("Cannot verify the previously copied file")
  checkTarget(previous, current, true)
}

export async function commitUpload(
  sftp: SFTPWrapper, path: string, options: FileCommit & { anonymousPart?: boolean; cleanupOnFreshChannel(path: string): Promise<void> }
): Promise<FileVersion> {
  const { signal, size, overwrite, write } = options
  const original = await remoteVersion(sftp, path, signal)
  checkTarget(options.confirmedTarget ?? original, original, overwrite)
  const name = posix.basename(path)
  const suffix = !options.anonymousPart && Buffer.byteLength(name) <= 160 ? "-" + name : ""
  const temporary = posix.join(posix.dirname(path), ".rocker-" + randomUUID() + suffix + ".part")
  const handle = await sftpOperation<Buffer>(sftp, signal, done => sftp.open(temporary, "wx", 0o600, done))
  let committed = false
  try {
    await sftpOperation<void>(sftp, signal, done => sftp.close(handle, err => done(err, undefined)))
    await write(temporary)
    let written = await remoteVersion(sftp, temporary, signal)
    checkLength(written, size)
    if (original && (original.mode & 0o777) !== (written.mode & 0o777)) {
      await sftpOperation<void>(sftp, signal, done => sftp.chmod(temporary, original.mode & 0o777, err => done(err, undefined)))
      written = await remoteVersion(sftp, temporary, signal)
      checkLength(written, size)
      if (!Number.isInteger(written.mode) || (written.mode & 0o777) !== (original.mode & 0o777)) {
        throw new Error("Cannot preserve destination permissions")
      }
    }
    checkTarget(original, await remoteVersion(sftp, path, signal), overwrite)
    await sftpOperation<void>(sftp, signal, done => {
      const complete = (error?: Error | null) => done(error, undefined)
      if (original) {
        try {
          sftp.ext_openssh_rename(temporary, path, complete)
          return
        } catch (error) {
          // ssh2 throws synchronously when the server did not advertise the extension.
          if (!(error instanceof Error && error.message === "Server does not support this extended request")) throw error
        }
      }
      sftp.rename(temporary, path, complete)
    })
    committed = true
    return written
  } finally {
    if (!committed && !signal.aborted) {
      const cleanup = AbortSignal.any([signal, AbortSignal.timeout(2000)])
      try {
        await sftpOperation<void>(sftp, cleanup, done => sftp.unlink(temporary, err => done(err, undefined)))
      } catch (error) {
        // A missing file needs no cleanup. Do not repeat an explicit permission denial.
        if (!(error instanceof Error && "code" in error && (error.code === 2 || error.code === 3))) {
          await options.cleanupOnFreshChannel(temporary).catch(() => undefined)
        }
      }
    } else if (!committed) {
      await options.cleanupOnFreshChannel(temporary).catch(() => undefined)
    }
  }
}
