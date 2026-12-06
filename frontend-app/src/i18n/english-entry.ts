/**
 * Classic entry built to `frontend/js/i18n-english.js`. It loads right after
 * `i18n.js` and gives classic lookups the bundled English messages.
 */
import { englishMessages } from './english'
import { installEnglishFallback } from './source'

const runtime = (globalThis as { prksI18n?: Parameters<typeof installEnglishFallback>[0] }).prksI18n
if (runtime) installEnglishFallback(runtime, englishMessages())

export default runtime
