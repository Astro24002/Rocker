export function removeEmitterListener<Args extends unknown[]>(target: unknown, event: string, listener: (...args: Args) => void): void {
  const emitter = target as { removeListener?: (event: string, listener: (...args: Args) => void) => unknown; off?: (event: string, listener: (...args: Args) => void) => unknown }
  if (typeof emitter.removeListener === "function") {
    emitter.removeListener(event, listener)
  } else {
    emitter.off?.(event, listener)
  }
}
