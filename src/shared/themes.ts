export const themeIds = ['forest'] as const
export type ThemeId = typeof themeIds[number]

export function isThemeId(value: unknown): value is ThemeId {
  return themeIds.some(id => id === value)
}
