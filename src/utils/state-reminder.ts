import type { ChatMessage } from '../types.js'
import { estimateMessageTokens } from './token-estimator.js'

export const REMINDER_DISTANCE_TOKENS = 8_192
export const REMINDER_DISTANCE_ROUNDS = 5
export const REMINDER_MIN_ROUNDS = 1

type ReminderDistance = { tokenDistance: number; assistantRounds: number }

/** Stop at the nearest anchor; only messages after it contribute to distance. */
export function scanReminderAnchor<T>(
  messages: ChatMessage[],
  identify: (message: ChatMessage) => T | undefined,
): ReminderDistance & { anchor?: T } {
  let tokenDistance = 0
  let assistantRounds = 0
  let inAssistantRound = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    const anchor = identify(message)
    if (anchor !== undefined) return { anchor, tokenDistance, assistantRounds }
    tokenDistance += estimateMessageTokens(message)
    const assistantSide = message.role === 'assistant' || message.role === 'assistant_progress'
      || message.role === 'assistant_tool_call' || message.role === 'assistant_thinking'
    if (assistantSide && !inAssistantRound) assistantRounds++
    inAssistantRound = assistantSide
  }
  return { tokenDistance, assistantRounds }
}

export function reminderDistanceReached(distance: ReminderDistance): boolean {
  return distance.assistantRounds >= REMINDER_MIN_ROUNDS
    && (distance.tokenDistance >= REMINDER_DISTANCE_TOKENS || distance.assistantRounds >= REMINDER_DISTANCE_ROUNDS)
}
