/** The Serbian Cyrillic letters in Latin, as the server's `prks.search_fold` reads them, with their accents. */
const LATIN: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', ђ: 'đ', е: 'e', ж: 'ž', з: 'z', и: 'i', ј: 'j', к: 'k', л: 'l', љ: 'lj', м: 'm',
  н: 'n', њ: 'nj', о: 'o', п: 'p', р: 'r', с: 's', т: 't', ћ: 'ć', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'č', џ: 'dž', ш: 'š',
}
const CYRILLIC: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(LATIN).map(([from, to]) => [to, from]))

/** Of lower-case text. */
export function serbianLatin(text: string): string {
  return text.replace(/[а-џ]/gu, (letter) => LATIN[letter] ?? letter)
}

/** Of lower-case text. A letter that Serbian does not have stays. */
export function serbianCyrillic(text: string): string {
  return text.replace(/lj|nj|dž|[a-zđžćčš]/gu, (letter) => CYRILLIC[letter] ?? letter)
}
