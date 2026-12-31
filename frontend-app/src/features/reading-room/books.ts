/** A book on a shelf: its left edge, width, height and look. */
type Book = [x: number, width: number, height: number, look?: 'tinted' | 'accent' | 'slides']

const upper: Book[] = [
  [26, 18, 57], [45.2, 18, 54], [64.4, 21, 46, 'tinted'], [86.6, 21, 55], [108.8, 13, 43],
  [123, 13, 42], [137.2, 11, 59], [149.4, 18, 60], [168.6, 13, 59, 'accent'], [208.8, 11, 41, 'tinted'],
  [221, 13, 59, 'accent'], [235.2, 18, 50], [254.4, 13, 56, 'tinted'], [268.6, 15, 55, 'accent'], [284.8, 11, 54],
  [297, 18, 57], [316.2, 11, 62, 'tinted'], [328.4, 13, 56, 'tinted'], [342.6, 11, 58], [354.8, 18, 43],
  [374, 18, 42], [393.2, 11, 46, 'tinted'], [405.4, 11, 55, 'tinted'], [417.6, 18, 53, 'accent'], [436.8, 13, 64],
  [451, 15, 42, 'tinted'], [467.2, 11, 53],
]
const lower: Book[] = [
  [26, 11, 44, 'tinted'], [38.2, 11, 40, 'accent'], [50.4, 18, 45], [69.6, 13, 54], [83.8, 13, 53],
  [98, 11, 52], [110.2, 13, 40, 'tinted'], [124.4, 21, 49, 'slides'], [146.6, 11, 46, 'tinted'], [158.8, 21, 60],
  [181, 11, 44, 'tinted'], [193.2, 15, 40], [209.4, 15, 66, 'tinted'], [225.6, 11, 42, 'accent'], [237.8, 21, 60, 'tinted'],
  [260, 21, 51, 'tinted'], [282.2, 18, 44], [301.4, 18, 66], [320.6, 18, 45], [365.8, 21, 47],
  [388, 13, 63], [402.2, 21, 46], [424.4, 18, 55], [443.6, 18, 41, 'accent'], [462.8, 11, 56],
]

const placed = (row: Book[], floor: number) => row.map(([x, width, height, look]) => ({ x, y: floor - height, width, height, look }))

export const books = [...placed(upper, 96), ...placed(lower, 186)]
