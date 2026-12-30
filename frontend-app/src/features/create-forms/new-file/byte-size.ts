import { fileSizeText } from '../../../domain/labels'

export function formatByteSize(n: number): string {
  const bytes = Number(n)
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  const digits = (value: number) => ({ maximumFractionDigits: value >= 10 ? 0 : 1 })
  if (bytes < 1024) return fileSizeText(Math.round(bytes), 'B')
  const units = ['KB', 'MB', 'GB', 'TB'] as const
  let at = 0
  let size = bytes / 1024
  for (; size >= 1024 && at < units.length - 1; at += 1) size /= 1024
  return fileSizeText(size, units[at]!, digits(size))
}
