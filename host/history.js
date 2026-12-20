/**
 * Read-only reconstruction of the visible transcript for a Session that is not
 * active in this window. Older conversations are loaded from persistence
 * without making them live; this module folds only the public, human-visible
 * surface events into the same messages shape `Session.deriveMessages()` gives
 * the live path, plus the latest completed turn, route, and unfinished goal.
 */
import { visibleText } from './prompt.js'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Fold one durable goal/change event onto the previous unfinished goal.
 * Completed and cleared goals are not unfinished and collapse to null.
 * @param {{ objective: string, phase: string } | null} previous - prior unfinished goal.
 * @param {any} data - goal/change payload from the session log.
 * @returns {{ objective: string, phase: string } | null} current unfinished goal.
 */
export function applyGoalChange(previous, data) {
  if (!isRecord(data)) return previous
  if (data.operation === 'clear' || data.goal === null) return null
  const goal = data.goal
  if (!isRecord(goal)) return previous
  if (goal.phase === 'complete') return null
  if (typeof goal.objective !== 'string' || goal.objective.trim() === '') return previous
  const phase = goal.phase === 'paused' || goal.phase === 'blocked' ? goal.phase : 'active'
  return { objective: goal.objective.trim(), phase }
}

/**
 * Extract the latest unfinished goal from a session event log.
 * @param {readonly any[]} events - session events in sequence order.
 * @returns {{ objective: string, phase: string } | null} unfinished goal, if any.
 */
export function extractGoalFromEvents(events) {
  let goal = null
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'goal/change') goal = applyGoalChange(goal, event.data)
  }
  return goal
}

/**
 * Reconstruct the visible transcript and the last settled exchange from raw
 * session events. Returns null unless the log ends with a completed turn whose
 * final surface message is an assistant reply with visible text.
 * @param {readonly any[]} events - session events in sequence order.
 * @returns {{
 *   messages: any[],
 *   turn: number,
 *   route: { provider: string, model: string } | null,
 *   goal: { objective: string, phase: string } | null,
 *   seq: number,
 * } | null} reconstructed history.
 */
export function reconstructTranscript(events) {
  if (!Array.isArray(events)) return null
  /** @type {Map<number, any>} */
  const surface = new Map()
  let route = null
  let goal = null
  let lastEnd = null
  let boundary = null
  let maxSeq = -1

  for (const event of events) {
    if (!isRecord(event)) continue
    if (Number.isInteger(event.seq) && event.seq > maxSeq) maxSeq = event.seq
    const type = event.type
    if (type === 'request/header') {
      const config = event.data?.header?.config
      if (isRecord(config) && typeof config.provider === 'string' && config.provider !== ''
        && typeof config.model === 'string' && config.model !== '') {
        route = { provider: config.provider, model: config.model }
      }
      continue
    }
    if (type === 'goal/change') {
      goal = applyGoalChange(goal, event.data)
      continue
    }
    if (type === 'turn/start') {
      boundary = { kind: 'start', turn: event.data?.turn }
      continue
    }
    if (type === 'turn/end') {
      boundary = { kind: 'end', turn: event.data?.turn }
      lastEnd = { turn: event.data?.turn, kind: event.data?.reason?.kind }
      continue
    }
    if (type !== 'user/message' && type !== 'assistant/message') continue
    if (!Number.isInteger(event.seq)) continue
    const op = event.surfaceOp
    if (op === 'append') {
      surface.set(event.seq, event)
    } else if (isRecord(op) && op.op === 'replace' && Number.isInteger(op.startSeq) && Number.isInteger(op.endSeq)) {
      for (const seq of [...surface.keys()]) {
        if (seq >= op.startSeq && seq <= op.endSeq) surface.delete(seq)
      }
      surface.set(event.seq, event)
    }
  }

  if (boundary === null || boundary.kind !== 'end' || lastEnd === null) return null
  if (lastEnd.kind !== 'completed' || !Number.isInteger(lastEnd.turn)) return null
  const nodes = [...surface.values()]
  if (nodes.length === 0) return null
  const tail = nodes[nodes.length - 1]
  if (tail.type !== 'assistant/message' || tail.data?.turn !== lastEnd.turn) return null
  const tailMessage = tail.data?.message
  if (!isRecord(tailMessage) || tailMessage.role !== 'assistant' || visibleText(tailMessage.content) === '') return null

  const messages = []
  for (const node of nodes) {
    if (node.type === 'user/message') {
      const message = node.data
      if (isRecord(message) && message.role === 'user' && message.source?.kind === 'user') messages.push(message)
    } else {
      const message = node.data?.message
      if (isRecord(message) && message.role === 'assistant') messages.push(message)
    }
  }
  return { messages, turn: lastEnd.turn, route, goal, seq: maxSeq + 1 }
}
