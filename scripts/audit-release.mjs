import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

// The Electron binary ships, but the npm installer dependencies do not. Renderer
// imports (including e.g. react-dom -> scheduler) are bundled despite dev: true.
function shippedPackages(manifest, lock) {
  const shipped = new Set([...Object.keys(manifest.dependencies), 'electron'])
  const seen = new Set()
  function visit(name, parent = '', optional = false) {
    let path = `${parent}node_modules/${name}`
    while (!lock.packages[path] && parent) {
      parent = parent.slice(0, parent.lastIndexOf('node_modules/'))
      path = `${parent}node_modules/${name}`
    }
    const entry = lock.packages[path]
    if (!entry && optional) return
    if (!entry) throw new Error(`Missing renderer dependency: ${name}`)
    if (seen.has(path)) return
    seen.add(path)
    shipped.add(name)
    const dependencies = { ...entry.peerDependencies, ...entry.dependencies, ...entry.optionalDependencies }
    for (const child of Object.keys(dependencies)) {
      const optionalChild = Object.hasOwn(entry.optionalDependencies ?? {}, child) ||
        (!Object.hasOwn(entry.dependencies ?? {}, child) && entry.peerDependenciesMeta?.[child]?.optional === true)
      visit(child, `${path}/`, optionalChild)
    }
  }
  for (const name of Object.keys(manifest.devDependencies)) {
    if (['react', 'react-dom', 'lucide-react'].includes(name) || name.startsWith('@xterm/')) visit(name)
  }
  return shipped
}

export function releaseFindings(report, manifest, lock) {
  const findings = report?.vulnerabilities
  if (report?.auditReportVersion !== 2 || report.error || !findings || Array.isArray(findings) ||
      typeof findings !== "object" || Object.keys(findings).length !== report.metadata?.vulnerabilities?.total) {
    throw new Error("Incomplete full dependency audit")
  }
  const shipped = shippedPackages(manifest, lock)
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 }
  const blockers = []
  for (const [name, { severity }] of Object.entries(findings)) {
    if (typeof severity !== 'string' || !Object.hasOwn(counts, severity)) throw new Error("Invalid severity")
    counts[severity]++
    if (severity === "critical" || (shipped.has(name) && severity === "high")) blockers.push(name)
  }
  if (Object.entries(counts).some(([level, count]) => report.metadata.vulnerabilities[level] !== count)) {
    throw new Error('Incomplete full dependency audit: severity counts disagree')
  }
  return blockers
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const audit = spawnSync(process.execPath, [process.env.npm_execpath, "audit", "--json", "--include=dev",
    "--registry=https://registry.npmjs.org"], { encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
  if (audit.error || ![0, 1].includes(audit.status)) throw new Error("Full dependency audit unavailable")
  const report = JSON.parse(audit.stdout)
  const blockers = releaseFindings(report, JSON.parse(readFileSync("package.json", "utf8")),
    JSON.parse(readFileSync('package-lock.json', 'utf8')))
  console.log(report.metadata.vulnerabilities)
  for (const [name, item] of Object.entries(report.vulnerabilities)) console.log(name, item.severity, item.range)
  if (blockers.length) throw new Error(`Release dependency blockers: ${blockers.join(", ")}`)
}
