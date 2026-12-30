const maxBytes = 100 * 1024
const maxEncodedLength = Math.ceil(maxBytes / 3) * 4
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})

export function decodeOsc52(data: string): string | undefined {
  if (data.length > maxEncodedLength + 2) return
  const start = data.startsWith('c;') ? 2 : data.startsWith(';') ? 1 : 0
  if (!start) return
  const encoded = data.slice(start)
  // No queries, clears, whitespace or partial padding. Allow unpadded Base64.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || (encoded.includes('=') && encoded.length % 4)) return
  try {
    const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')
    const bytes = atob(padded)
    if (bytes.length > maxBytes || btoa(bytes) !== padded) return
    const text = utf8.decode(Uint8Array.from(bytes, char => char.charCodeAt(0)))
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) return text
  } catch {
    // Invalid Base64 or UTF-8. Never expose the payload in logs.
  }
}

export async function copyOsc52(data: string): Promise<void> {
  const text = decodeOsc52(data)
  if (!text) return
  try {
    await navigator.clipboard?.writeText(text)
  } catch {
    // Do not retry against a different foreground window or session.
  }
}
