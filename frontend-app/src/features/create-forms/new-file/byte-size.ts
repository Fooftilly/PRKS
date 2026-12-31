import { fileSizeText } from '../../../domain/labels'

export function formatByteSize(n: number): string {
  const bytes = Number(n)
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  const digits = (value: number) => ({ maximumFractionDigits: value >= 10 ? 0 : 1 })
  if (bytes < 1024) return fileSizeText(Math.round(bytes), 'B')
  if (bytes < 1024 * 1024) return fileSizeText(bytes / 1024, 'KB', digits(bytes / 1024))
  const mb = bytes / (1024 * 1024)
  return fileSizeText(mb, 'MB', digits(mb))
}
