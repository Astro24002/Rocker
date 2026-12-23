export class SerializedOperationQueue {
  private tail = Promise.resolve()

  public constructor(private readonly beforeRun?: () => void) {}

  public run<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(() => {
      this.beforeRun?.()
      return operation()
    })
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }
}
