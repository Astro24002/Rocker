import { spawn } from "node:child_process"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const DEFAULT_SOAK_DURATION_MS = 1_800_000
export const MIN_SOAK_DURATION_MS = 1_000

export function parseSoakArgs(args, env = process.env) {
  if (args.length === 1 && args[0] === "--release-gate") {
    const rcPush = env.GITHUB_EVENT_NAME === "push" && /^refs\/tags\/v\d+\.\d+\.\d+-rc\.\d+$/.test(env.GITHUB_REF ?? "")
    return { durationMs: rcPush ? 180_000 : DEFAULT_SOAK_DURATION_MS }
  }
  let durationMs = DEFAULT_SOAK_DURATION_MS
  let isolateFixture = false
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === "--isolate-fixture") {
      isolateFixture = true
      continue
    }
    let value
    if (argument === "--duration-ms") {
      value = args[++index]
      if (value === undefined) throw new Error("Missing value for --duration-ms")
    } else if (argument.startsWith("--duration-ms=")) {
      value = argument.slice("--duration-ms=".length)
    } else {
      throw new Error(`Unknown soak option: ${argument}`)
    }

    durationMs = Number(value)
    if (!Number.isSafeInteger(durationMs) || durationMs < MIN_SOAK_DURATION_MS) {
      throw new Error(`Soak duration must be at least ${MIN_SOAK_DURATION_MS}ms`)
    }
  }
  return isolateFixture ? { durationMs, isolateFixture } : { durationMs }
}

export function runSoak({ durationMs, isolateFixture = false } = parseSoakArgs(process.argv.slice(2))) {
  const vitest = resolve("node_modules/vitest/vitest.mjs")
  const child = spawn(process.execPath, [
    vitest,
    "run",
    "electron/ssh/terminal-soak.test.ts",
    "--project=electron"
  ], {
    cwd: resolve("."),
    env: { ...process.env, ROCKER_SOAK: "1", ROCKER_SOAK_DURATION_MS: String(durationMs),
      ROCKER_SOAK_ISOLATE_FIXTURE: isolateFixture ? "1" : "0" },
    stdio: "inherit"
  })

  return new Promise((resolveExit, reject) => {
    child.once("error", reject)
    child.once("exit", (code, signal) => resolveExit(signal ? 1 : (code ?? 1)))
  })
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined
if (invokedPath === import.meta.url) {
  runSoak().then((code) => {
    process.exitCode = code
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
