import { onBeforeUnmount } from 'vue'
import { clearDialogLifecycle, setDialogLifecycle, type DialogLifecycle } from '../../modal/dialogs'

// The shell hides all Settings panels together. Share its one lifecycle slot.
const listeners = new Set<() => void>()
const lifecycle: DialogLifecycle = {
  closed() {
    for (const clear of listeners) clear()
  },
}

export function onSettingsClosed(clear: () => void): void {
  listeners.add(clear)
  setDialogLifecycle('settings-modal', lifecycle)
  onBeforeUnmount(() => {
    listeners.delete(clear)
    if (!listeners.size) clearDialogLifecycle('settings-modal', lifecycle)
  })
}
