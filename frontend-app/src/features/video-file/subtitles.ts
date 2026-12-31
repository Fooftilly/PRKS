import type { Transcript, TranscriptCue } from '../../api/recordings'

/** Seconds that a part stays when neither it nor the next one tells its end. */
const SAID_FOR = 5

const plain = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')

/** The parts that have a time, each with its end, in milliseconds. */
function timedParts(cues: readonly TranscriptCue[]): { at: number; end: number; text: string }[] {
  const parts: { at: number; end: number; text: string }[] = []
  let next: number | null = null
  for (const { at_ms: at, end_ms: end, text } of [...cues].reverse()) {
    if (at == null) continue
    parts.push({ at, end: end ?? next ?? at + SAID_FOR * 1000, text })
    next = at
  }
  return parts.reverse()
}

/** Puts the subtitles into the player of the browser, which then shows them on the full screen too. */
export function subtitlesOf(video: HTMLVideoElement): { put(transcript: Transcript | null, lang: string): void; show(on: boolean): void } {
  let track: TextTrack | null = null
  let shown = false
  return {
    put(transcript, lang) {
      // A track that a script added can never leave the video again.
      if (track) {
        for (const cue of [...track.cues ?? []]) track.removeCue(cue)
        track.mode = 'disabled'
      }
      track = null
      if (!transcript) return
      track = video.addTextTrack('subtitles', transcript.name, lang)
      track.mode = shown ? 'showing' : 'hidden'
      for (const { at, end, text } of timedParts(transcript.cues)) {
        if (end > at) track.addCue(new VTTCue(at / 1000, end / 1000, plain(text)))
      }
    },
    show(on) {
      shown = on
      if (track) track.mode = on ? 'showing' : 'hidden'
    },
  }
}
