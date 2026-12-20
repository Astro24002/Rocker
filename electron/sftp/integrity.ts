import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import type { SFTPWrapper, Stats } from "ssh2"
import { sftpOperation } from "./sftp-operation"

export async function verifyCopy(sftp: SFTPWrapper, local: string, remote: string, size: number, signal: AbortSignal): Promise<void> {
  const localHash = createHash("sha256")
  const remoteHash = createHash("sha256")
  let length = 0
  for await (const chunk of createReadStream(local, { signal })) {
    length += chunk.length
    if (length > size) throw new Error("File changed during verification")
    localHash.update(chunk)
  }
  const info = await sftpOperation<Stats>(sftp, signal, done => sftp.lstat(remote, done))
  if (!info.isFile() || info.size !== size || length !== size) throw new Error("File changed during verification")
  const handle = await sftpOperation<Buffer>(sftp, signal, done => sftp.open(remote, "r", done))
  try {
    const buffer = Buffer.alloc(32 * 1024)
    let position = 0
    while (position < size) {
      const requested = Math.min(size - position, buffer.length)
      const count = await sftpOperation<number>(sftp, signal, done => {
        sftp.read(handle, buffer, 0, requested, position, (err, bytes) => done(err, bytes))
      })
      if (!Number.isInteger(count) || count < 1 || count > requested) throw new Error("Incomplete SFTP verification read")
      remoteHash.update(buffer.subarray(0, count))
      position += count
    }
  } finally {
    if (!signal.aborted) await sftpOperation<void>(sftp, AbortSignal.any([signal, AbortSignal.timeout(5000)]), done =>
      sftp.close(handle, err => done(err, undefined)))
  }
  if (!localHash.digest().equals(remoteHash.digest())) throw new Error("SHA-256 verification failed")
}
