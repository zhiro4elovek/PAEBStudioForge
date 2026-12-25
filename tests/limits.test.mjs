import test from 'node:test'
import assert from 'node:assert/strict'
import { codexWindows, claudeWindows } from '../limits.mjs'
test('Codex maps windows by duration and preserves zero', () => {
  const data = codexWindows({
    secondary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 10 },
    primary: { usedPercent: 100, windowDurationMins: 10080 },
  })
  assert.deepEqual(data['5h'], { left: 100, reset: 10000 })
  assert.equal(data['1w'].left, 0)
  assert.deepEqual(codexWindows(null), {})
})
test('Claude distinguishes weekly total from model quotas', () => {
  const data = claudeWindows(
    'Current session: 0% used · resets Dec 21\nCurrent week (all models): 18% used\nCurrent week (Sonnet only): 50% used',
  )
  assert.deepEqual(data['5h'], { left: 100, reset: 'Dec 21' })
  assert.equal(data['1w'].left, 82)
  assert.deepEqual(claudeWindows('Unavailable'), {})
})
