import { expect, it } from 'vitest'
import { deliveryMode } from '../src/executor/dsh.ts'

it('steers into an open turn and wakes an idle Session with a followup', () => {
  expect(deliveryMode('running')).toBe('steer')
  expect(deliveryMode('idle')).toBe('queue')
  // A Session that is not there yet has no turn either.
  expect(deliveryMode(undefined)).toBe('queue')
})
