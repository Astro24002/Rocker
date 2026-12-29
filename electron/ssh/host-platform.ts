import type { Client } from 'ssh2'
import type { HostPlatform } from '../storage/types'

// Hints are for the icon only. Never persist a banner or reuse it as trust data.
const platforms = new WeakMap<Client, Promise<HostPlatform | undefined>>()

export function platformFromText(text: string): HostPlatform | undefined {
  const id = /^ID=["']?([a-z0-9_-]+)/im.exec(text)?.[1] ?? text
  if (/\bubuntu\b/i.test(id)) return 'ubuntu'
  if (/\bdebian\b/i.test(id)) return 'debian'
  if (/\blinux\b/i.test(id)) return 'linux'
}

export function observePlatform(client: Client, configured?: HostPlatform) {
  if (configured) platforms.set(client, Promise.resolve(configured))
  const hint = (value: string) => {
    const platform = platformFromText(value.slice(0, 4096))
    if (platform && !platforms.has(client)) platforms.set(client, Promise.resolve(platform))
  }
  client.once('greeting', hint)
  client.once('banner', hint)
}

export function detectPlatform(client: Client, enabled: boolean, probe: () => Promise<string>) {
  const known = platforms.get(client)
  if (known || !enabled) return known
  const result = probe().then(platformFromText, () => undefined)
  platforms.set(client, result)
  return result
}
