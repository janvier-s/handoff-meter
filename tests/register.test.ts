import { expect, test } from 'claude-code/testing'

import { estimate, priceOf } from '../hooks/register'

const OPUS: [number, number, number] = [0.2, 8, 20]
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9

test('estimate: a small context says carry on, a big one says hand off', async () => {
  expect(estimate(60000, 30000, 8, 10, OPUS).saving < 0).toBe(true)
  const big = estimate(150000, 30000, 8, 10, OPUS)
  // 10 turns x 8 requests x 150k x $0.20/M = $2.40 carrying on
  expect(near(big.cont, 2.4)).toBe(true)
  // once: 150k x 0.2 + 4k x 20 + 59k x 8 (per M) = $0.582; then 10 x 8 x 59k x 0.2/M = $0.944
  expect(near(big.hand, 1.526)).toBe(true)
  expect(big.breakEven).toBe(4)
})

test('estimate: a context no bigger than a fresh start never pays back', async () => {
  expect(estimate(50000, 30000, 8, 10, OPUS).breakEven).toBe(null)
})

test('every current family has its own price, whatever the id looks like', async () => {
  const cases: Array<[string, number, [number, number, number]]> = [
    ['claude-fable-5-2', 50000, [0.2, 16, 40]],
    ['claude-mythos-5-2', 50000, [0.2, 16, 40]],
    ['claude-fable-5-1', 50000, [0.25, 20, 50]],
    ['claude-fable-5', 50000, [1, 20, 50]],
    ['claude-opus-5-5', 50000, [0.2, 8, 20]],
    ['claude-opus-5-5[1m]', 50000, [0.2, 8, 20]],
    ['Claude Opus 5.5', 50000, [0.2, 8, 20]],
    ['claude-opus-5', 50000, [0.5, 10, 25]],
    ['claude-opus-4-8', 50000, [0.5, 10, 25]],
    ['claude-sonnet-5-5', 50000, [0.1, 4, 10]],
    ['claude-sonnet-5', 50000, [0.2, 4, 10]],
    ['claude-sonnet-4-6', 50000, [0.3, 6, 15]],
    ['claude-haiku-5-5', 50000, [0.01, 0.2, 0.5]],
    ['claude-haiku-5-5', 150000, [0.05, 1, 2.5]],
    ['claude-haiku-4-5', 50000, [0.1, 2, 5]],
  ]
  for (const [model, tokens, want] of cases) expect([model, priceOf(model, tokens)]).toEqual([model, want])
  expect(priceOf('some-other-model', 50000)).toBe(null)
})

type Run = { logs: string[]; statuses: Array<string | undefined>; sends: Array<{ drop?: string; text?: string }> }

// Drives the mod as a session would: start, a send, one turn of 8 requests reporting a context, then three more sends.
async function session($: any, on: any, o: { ctx: number; resumed?: number; model?: string; effort?: string; guard?: string; origin?: string }): Promise<Run> {
  const model = o.model ?? 'claude-opus-5-5'
  const run: Run = { logs: [], statuses: [], sends: [] }
  const store = new Map<string, unknown>(o.guard ? [['guard', o.guard]] : [])
  on('command.register', () => ({ value: { command: 'handoff-meter' } }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: model }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1000000, ...(o.resumed ? { tokens: o.resumed } : {}) }, rateLimits: [] } }))
  on('store.get', (_: unknown, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: unknown, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('ui.log', (_: unknown, e: any) => { run.logs.push(e.text); return { value: undefined } })
  on('ui.status', (_: unknown, e: any) => { run.statuses.push(e.text); return { value: undefined } })
  on('prompt.submit', (_: unknown, e: any) => ({ text: e.text }))
  on('turn.step', async function* (_: unknown, e: any) {
    return {
      turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn',
      usage: { model, input_tokens: 10, output_tokens: 100, cache_read_input_tokens: o.ctx - 10, cache_creation_input_tokens: 0 },
    }
  })
  on('turn.complete', () => ({ text: '' }))

  const origin = { kind: o.origin ?? 'user' }
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  run.sends.push(await $.prompt.submit({ text: 'first', origin }))
  for (let i = 0; i < 8; i++) {
    for await (const _ of $.turn.step({ turnId: 't1', index: i, model, messageCount: 2 + i, ...(o.effort ? { effort: o.effort } : {}) })) { /* drain */ }
  }
  await $.turn.complete({ turnId: 't1', answer: '', stopReason: 'end_turn' })
  for (const text of ['second', 'second again', 'third']) run.sends.push(await $.prompt.submit({ text, origin }))
  return run
}

const warnings = (r: Run) => r.logs.filter(l => l.startsWith('handoff-meter'))
const drops = (r: Run) => r.sends.filter(x => x.drop)

test('a 40k session raises nothing', async ($, on) => {
  const r = await session($, on, { ctx: 40000 })
  expect(warnings(r).length + drops(r).length).toBe(0)
  expect(r.statuses.filter(Boolean).length).toBe(0)
})

test('like cache-tax: a 250k send is dropped once with the figures, the resend goes through', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000 })
  expect(r.sends[0]?.drop).toContain('handoff-meter: context 250k')
  expect(r.sends[0]?.drop).toContain('Send it again')
  // The resend, and everything after it, goes through.
  expect(r.sends.slice(1).map(x => x.text)).toEqual(['second', 'second again', 'third'])
  expect(warnings(r).length).toBe(0)
  expect(r.statuses.some(s => typeof s === 'string' && s.startsWith('hand off saves'))).toBe(true)
})

test('guard warn: the figures are shown once and nothing is dropped', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, guard: 'warn' })
  expect(drops(r).length).toBe(0)
  expect(warnings(r).length).toBe(1)
})

test('a prompt no person sent is never dropped', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, origin: 'task-notification' })
  expect(drops(r).length).toBe(0)
  expect(warnings(r)[0]).toContain('Sending anyway')
})

for (const model of ['claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    test(`${model} at ${effort}: a 600k context is stopped once`, async ($, on) => {
      const r = await session($, on, { ctx: 600000, resumed: 600000, model, effort })
      // Effort changes how much a turn spends, never the price; Haiku 5.5 past 100k pays its long-prompt price.
      expect(drops(r).length).toBe(1)
    })
  }
}
