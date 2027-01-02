/** A formula in a line of text. */
export const INLINE_FORMULA = /\$(?![\s$])(?:\\.|[^\\$\n])*?(?:\\.|[^\\$\s])\$(?!\d)/.source
/** Words between two pairs of equal signs. */
export const MARKED_WORDS = /==(?=[^\s=])([^\n]*?[^\s=])==(?!=)/.source
/** A formula over several lines. */
export const LONG_FORMULA = /\$\$[^$]+\$\$/.source
