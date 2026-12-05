import { shallowRef } from 'vue'
import { i18nRuntime, setLocaleTracker } from './index'
import type { PrksI18nRuntime } from './runtime'

const revision = shallowRef(0)
const followed = new WeakSet<PrksI18nRuntime>()

/** Makes every `t()` and `formatters()` read reactive. Called once when the Vue application mounts. */
export function installLocaleReactivity(runtime: PrksI18nRuntime = i18nRuntime()): void {
  setLocaleTracker(() => void revision.value)
  if (followed.has(runtime)) return
  followed.add(runtime)
  runtime.subscribe(() => {
    revision.value += 1
  })
}
