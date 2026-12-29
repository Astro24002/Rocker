import { useI18n } from '../i18n'
import { themeIds } from '../shared/themes'

export function ThemeOptions() {
  const { t } = useI18n()
  return themeIds.map(id => <option key={id} value={id}>{t(`settings.theme.${id}`)}</option>)
}
