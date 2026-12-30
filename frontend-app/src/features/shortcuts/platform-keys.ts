/** The signs on the modifier keys of this computer. */
export const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)
export const MOD_KEY = isMac ? '⌘' : 'Ctrl'
export const ALT_KEY = isMac ? '⌥' : 'Alt'
