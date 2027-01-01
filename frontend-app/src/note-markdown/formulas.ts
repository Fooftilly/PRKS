/** A formula in a line of text. */
export const INLINE_FORMULA = /\$(?![\s$])(?:\\.|[^\\$\n])*?(?:\\.|[^\\$\s])\$(?!\d)/.source
/** A formula over several lines. */
export const LONG_FORMULA = /\$\$[^$]+\$\$/.source
