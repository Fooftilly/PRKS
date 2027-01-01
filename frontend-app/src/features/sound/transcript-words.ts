import { t, type LiveText } from '../../i18n'

type Word = 'title' | 'discard' | 'none' | 'add' | 'choose' | 'find' | 'noHit' | 'loading' | 'notRead' | 'saving' | 'notSaved' | 'notDeleted'
  | 'notAllRead' | 'addApart' | 'changed' | 'gone' | 'empty' | 'tooLong'

export const TRANSCRIPT_WORDS: Readonly<Record<Word, LiveText>> = {
  title: () => t('sound.transcript.title'),
  discard: () => t('sound.transcript.discard'),
  none: () => t('sound.transcript.none'),
  add: () => t('sound.transcript.add'),
  choose: () => t('sound.transcript.choose'),
  find: () => t('sound.transcript.find'),
  noHit: () => t('sound.transcript.noHit'),
  loading: () => t('sound.transcript.loading'),
  notRead: () => t('sound.transcript.notRead'),
  saving: () => t('sound.transcript.saving'),
  notSaved: () => t('sound.transcript.notSaved'),
  notDeleted: () => t('sound.transcript.notDeleted'),
  notAllRead: () => t('sound.transcript.notAllRead'),
  addApart: () => t('sound.transcript.addApart'),
  changed: () => t('sound.transcript.changed'),
  gone: () => t('sound.transcript.gone'),
  empty: () => t('sound.transcript.empty'),
  tooLong: () => t('sound.transcript.tooLong'),
}

/** The same text file is the transcript of a recording and the subtitles of a video. */
export const SUBTITLE_WORDS: Readonly<Record<Word, LiveText>> = {
  title: () => t('sound.subtitles.title'),
  discard: () => t('sound.subtitles.discard'),
  none: () => t('sound.subtitles.none'),
  add: () => t('sound.subtitles.add'),
  choose: () => t('sound.subtitles.choose'),
  find: () => t('sound.subtitles.find'),
  noHit: () => t('sound.subtitles.noHit'),
  loading: () => t('sound.subtitles.loading'),
  notRead: () => t('sound.subtitles.notRead'),
  saving: () => t('sound.subtitles.saving'),
  notSaved: () => t('sound.subtitles.notSaved'),
  notDeleted: () => t('sound.subtitles.notDeleted'),
  notAllRead: () => t('sound.subtitles.notAllRead'),
  addApart: () => t('sound.subtitles.addApart'),
  changed: () => t('sound.subtitles.changed'),
  gone: () => t('sound.subtitles.gone'),
  empty: () => t('sound.subtitles.empty'),
  tooLong: () => t('sound.subtitles.tooLong'),
}
