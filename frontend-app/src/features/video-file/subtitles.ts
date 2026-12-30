import type { Transcript, TranscriptCue } from '../../api/recordings'

/** Seconds that a part stays when neither it nor the next one tells its end. */
const SAID_FOR = 5

const plain = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')

function endOf(cues: readonly TranscriptCue[], at: number): number {
  const cue = cues[at]!
  const next = cues.slice(at + 1).find((one) => one.at_ms != null)?.at_ms
  const end = cue.end_ms ?? next ?? cue.at_ms! + SAID_FOR * 1000
  return end / 1000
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
      for (const [at, cue] of transcript.cues.entries()) {
        if (cue.at_ms == null) continue
        const end = endOf(transcript.cues, at)
        if (end > cue.at_ms / 1000) track.addCue(new VTTCue(cue.at_ms / 1000, end, plain(cue.text)))
      }
    },
    show(on) {
      shown = on
      if (track) track.mode = on ? 'showing' : 'hidden'
    },
  }
}
