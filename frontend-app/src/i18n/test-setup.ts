import '../../../frontend/js/name-order.js'
import { setSourceMessages } from './index'
import { englishMessages } from './english'
import { installLocaleReactivity } from './vue'
import { bundledCatalogs } from './catalog'
import { createI18nRuntime } from './runtime'

window.prksI18n = createI18nRuntime({
  catalogs: bundledCatalogs(),
  storage: null,
  languages: () => ['en-US'],
  onMissingKey: (key) => {
    throw new Error(`PRKS i18n: no English message for "${key}"`)
  },
})

setSourceMessages(englishMessages())
installLocaleReactivity()
