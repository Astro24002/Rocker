export class TransferQueue {
  private running = 0
  private readonly pending = new Set<() => void>()

  constructor(private readonly limit: number) {}

  async run(signal: AbortSignal, work: () => Promise<void>): Promise<void> {
    if (signal.aborted) return
    if (this.running >= this.limit) {
      const admitted = await new Promise<boolean>(resolve => {
        const cancel = () => { this.pending.delete(start); resolve(false) }
        const start = () => {
          this.pending.delete(start)
          signal.removeEventListener("abort", cancel)
          resolve(true)
        }
        this.pending.add(start)
        signal.addEventListener("abort", cancel, { once: true })
      })
      if (!admitted) return
    } else this.running++
    try {
      if (!signal.aborted) await work()
    } finally {
      const next = this.pending.values().next().value
      if (next) next()
      else this.running--
    }
  }
}
