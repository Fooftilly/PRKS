interface Answered {
  acknowledged?: unknown
  refused?: { entity_type?: string }
  op?: { entity_type?: string }
}

/** Hears each answer of the server to a change of a tag, in this tab or in another one. */
export function watchTagAnswers(listener: () => void): () => void {
  const stop = window.prksSync?.subscribe?.((event) => {
    const heard = event as (Answered & { relayed?: Answered }) | undefined
    const answer = heard?.relayed ?? heard
    const op = answer?.acknowledged ? answer.op : answer?.refused
    if (op?.entity_type === 'tag') listener()
  })
  return typeof stop === 'function' ? stop : () => undefined
}
