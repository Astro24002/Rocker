// A server-provided component must identify a single local entry without rewriting its name.
export function isDownloadName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\u0000")) return false
  if (platform !== "win32") return true
  if (/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(name)) return false
  const stem = name.split(".", 1)[0].trimEnd()
  return !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(stem)
}
