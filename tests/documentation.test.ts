import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'

it('keeps project plans free of tool-specific execution headers and retired paths', () => {
  const stale = globSync('docs/**/*.md').filter(file =>
    /^(?:> .*REQUIRED SUB-SKILL|> .*superpowers:)|docs\/superpowers\//im.test(readFileSync(file, 'utf8')) ||
    file.replaceAll('\\', '/').startsWith('docs/superpowers/')
  )
  expect(stale).toEqual([])
})

it('keeps local Markdown links and images reachable after repository moves', () => {
  const missing: string[] = []
  for (const file of globSync(['*.md', 'docs/**/*.md', '.github/**/*.md'])) {
    const text = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '')
    for (const [, target] of text.matchAll(/(?:\]\(|<img src=")([^\s)"]+)/g)) {
      if (/^(?:[a-z]+:|#|\/\/)/i.test(target)) continue
      const path = decodeURIComponent(target.split(/[?#]/)[0])
      if (!existsSync(resolve(dirname(file), path))) missing.push(`${file} -> ${target}`)
    }
  }
  expect(missing).toEqual([])
})
