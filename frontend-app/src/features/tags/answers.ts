interface Answered {
  acknowledged?: unknown
  refused?: { entity_type?: string }
  op?: { entity_type?: string }
}

/**
 * Hears each answer of the server to a change of a tag, in this tab or in
 * another one, and each other event of the queue apart from it.
 */
export function watchTagAnswers(answered: () => void, queueChanged: () => void): () => void {
  const stop = window.prksSync?.subscribe?.((event) => {
    const heard = event as (Answered & { relayed?: Answered }) | undefined
    const answer = heard?.relayed ?? heard
    const op = answer?.acknowledged ? answer.op : answer?.refused
    if (op?.entity_type === 'tag') answered()
    else if (!op) queueChanged()
  })
  return typeof stop === 'function' ? stop : () => undefined
}
