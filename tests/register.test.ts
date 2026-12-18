import { expect, mock, test } from 'claude-code/testing'

import { parseProgress, progressSnapshot, pruneReads, compact, estimate, excerpt, handoffPrompt, median, orchestratedTranscript, priceOf, pushed, question, touchedDirs, withHeld } from '../hooks/register'

const OPUS: [number, number, number] = [0.2, 8, 20]
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9

test('estimate: a small context says carry on, a big one says hand off', async () => {
  expect(estimate(60000, 30000, 8, 10, OPUS).saving < 0).toBe(true)
  const big = estimate(150000, 30000, 8, 10, OPUS, 3000, 25000)
  // 10 turns x 8 requests x 150k x $0.20/M = $2.40 carrying on
  expect(near(big.cont, 2.4)).toBe(true)
  // nothing is written from this context: once = 58k x $8/M = $0.464; then 10 x 8 x 58k x 0.2/M = $0.928
  expect(near(big.hand, 1.392)).toBe(true)
  expect(big.breakEven).toBe(4)
})

test('estimate: a cold cache adds the rewrite to carrying on, and can pay a handoff at once', async () => {
  const warm = estimate(260000, 30000, 8, 10, OPUS, 3000, 25000)
  const cold = estimate(260000, 30000, 8, 10, OPUS, 3000, 25000, true)
  // 260k x ($8 - $0.20)/M = $2.028 more
  expect(near(cold.cont - warm.cont, 2.028)).toBe(true)
  expect(near(cold.hand, warm.hand)).toBe(true)
  expect(cold.breakEven).toBe(0)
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

test('median and pushed: one odd turn or session does not move the estimate', async () => {
  expect(median([8, 9, 40])).toBe(9)
  expect(median([8, 40])).toBe(24)
  expect(pushed([1, 2, 3, 4, 5], 6, 5)).toEqual([2, 3, 4, 5, 6])
  // A 120k first message among 30k fresh starts leaves the baseline at 30k.
  expect(median(pushed([30000, 31000, 29000, 30500], 120000, 5))).toBe(30500)
})

const TRANSCRIPT = [
  '{"partial row',
  JSON.stringify({ type: 'user', message: { content: 'please fix the parser' } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at it.' }, { type: 'tool_use', name: 'Bash', input: {} }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'lots of output' }] } }),
  JSON.stringify({ type: 'user', isMeta: true, message: { content: 'meta row' } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Fixed.' }] } }),
].join('\n')

test('excerpt keeps what was said: no tool calls, no tool output, no narration', async () => {
  expect(excerpt(TRANSCRIPT)).toBe('U: please fix the parser\nA: Fixed.')
})

const call = (name: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: {} }] } })
const said = (type: string, text: string) => JSON.stringify({ type, message: { content: [{ type: 'text', text }] } })

test('excerpt does not nest an earlier handoff prompt', async () => {
  const t = ['x', said('user', 'Continue work from the prior Orca session using the context below.\n[assistant] [tool Bash]'), said('assistant', 'Picking up.')].join('\n')
  expect(excerpt(t)).toBe('A: Picking up.')
})

test('excerpt keeps one answer per turn, and only the first paragraph of older ones', async () => {
  const t = ['x',
    said('user', 'one'), said('assistant', 'Status.'), call('Bash'), said('assistant', 'Report one.\n\nMore detail.'),
    said('user', 'two'), said('assistant', 'Report two.\n\nWhole.'),
  ].join('\n')
  expect(excerpt(t)).toBe('U: one\nA: Report one. […]\nU: two\nA: Report two.\nWhole.')
})

test('excerpt drops code blocks, pastes, reminders and notifications', async () => {
  const t = ['x',
    said('user', 'fix it\n<pasted_content id="a">\nhuge log\n</pasted_content id="a">\n<system-reminder>noise</system-reminder>'),
    said('user', '<task-notification>done</task-notification>'),
    said('user', '[Request interrupted by user]'),
    said('assistant', 'Run this:\n```sh\nnpm test\n```\nThen reload.'),
  ].join('\n')
  expect(excerpt(t)).toBe('U: fix it\n[paste]\nA: Run this:\n[code]\nThen reload.')
})

test('excerpt stays under its cap, keeping the goal, the newest messages and the last answer', async () => {
  const rows = ['x']
  for (let i = 0; i < 40; i++) rows.push(said('user', `ask ${i} ${'u'.repeat(1000)}`), said('assistant', `answer ${i} ${'a'.repeat(3000)}`))
  const out = excerpt(rows.join('\n'))
  expect(out.length <= 5000).toBe(true)
  expect(out.startsWith('U: ask 0 ')).toBe(true)
  expect(out).toContain('[earlier turns omitted]')
  expect(out).toContain('U: ask 39 ')
  expect(out).toContain('A: answer 39 ')
  expect(out.includes('ask 5 ')).toBe(false)
})

test('excerpt takes the goal from the head of a transcript too long to read whole', async () => {
  const head = ['{}', said('user', 'the goal'), '{"cut'].join('\n')
  expect(excerpt(['x', said('user', 'later'), said('assistant', 'ok')].join('\n'), 5000, head)).toBe('U: the goal\n[earlier turns omitted]\nU: later\nA: ok')
})

test('compact drops bold, table rules and padding, and blank lines', async () => {
  expect(compact('**Book**\n\n| Book | Diffs |\n|---|---:|\n| 4 Kings  | 60 |\n\n- a  ')).toBe('Book\nBook | Diffs\n4 Kings | 60\n- a')
})

test('touchedDirs finds cd and git -C targets, newest first, and skips variables', async () => {
  const bash = (command: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } })
  const t = ['x', bash('cd ~/repo-a && ls'), bash('cd $TMPDIR/s && python3 x.py'), bash('git -C "/w/repo b" status; cd /w/c')].join('\n')
  expect(touchedDirs(t, '/Users/me')).toEqual(['/w/repo b', '/w/c', '/Users/me/repo-a'])
})

type Run = { options: unknown[][]; logs: string[]; statuses: Array<string | undefined>; sends: Array<{ drop?: string; text?: string }>; asks: string[]; runs: string[][]; fills: string[]; commands: string[]; toasts: string[]; store: Map<string, unknown> }

// Drives the mod as a session would: start, a send, one turn of 8 requests reporting a context, then three more sends.
async function session($: any, on: any, o: { batches?: string[][]; ctx: number; resume?: Record<string, unknown>; resumed?: number; model?: string; effort?: string; guard?: string; origin?: string; ask?: string; orcaFails?: boolean; fill?: boolean; texts?: string[]; env?: Record<string, string>; hasExit?: boolean; first?: string; ctxs?: number[]; afterTurn?: () => Promise<void>; git?: (args: string[]) => { exitCode: number; stdout: string; stderr: string } | undefined; toolUses?: Array<Record<string, unknown>>; transcript?: string }): Promise<Run> {
  const model = o.model ?? 'claude-opus-5-5'
  const run: Run = { options: [], logs: [], statuses: [], sends: [], asks: [], runs: [], fills: [], commands: [], toasts: [], store: new Map() }
  const store = run.store
  if (o.guard) store.set('guard', o.guard)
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
      turnId: e.turnId, index: e.index, answer: '', toolUses: e.index === 0 ? (o.toolUses ?? []) : [], stopReason: 'end_turn',
      usage: { model, input_tokens: 10, output_tokens: 100, cache_read_input_tokens: (o.ctxs?.[e.index] ?? o.ctx) - 10, cache_creation_input_tokens: 0 },
    }
  })
  on('turn.complete', () => ({ text: '' }))
  if (o.fill) on('prompt.fill', (_: unknown, e: any) => { run.fills.push(e.text); return { isFilled: true } })
  if (o.ask) {
    on('tool.call', { tool: 'AskUserQuestion' }, (_: unknown, e: any) => {
      const q = e.questions[0].question
      run.asks.push(q)
      run.options.push(e.questions[0].options)
      return { result: { questions: e.questions, answers: { [q]: o.ask } } }
    })
    on('session.info', () => ({ value: { transcriptPath: '/t/session.jsonl' } }))
    on('session.cwd', () => ({ value: '/w/sub' }))
    on('fs.stat', () => ({ value: { size: (o.transcript ?? TRANSCRIPT).length } }))
    on('fs.read', () => ({ value: o.transcript ?? TRANSCRIPT }))
    on('env.get', (_: unknown, e: any) => ({ value: o.env?.[e.name] }))
    on('clock.sleep', () => ({ value: undefined }))
    on('ui.toast', (_: unknown, e: any) => { run.toasts.push(e.text); return { value: undefined } })
    on('command.list', () => ({ value: o.hasExit ? [{ name: 'exit' }, { name: 'help' }] : [{ name: 'help' }] }))
    on('command.run', { command: 'exit' }, () => { run.commands.push('exit'); return { text: '' } })
    on('process.run', (_: unknown, e: any) => {
      if (e.argv[0] === 'git') return { value: o.git?.(e.argv.slice(1)) ?? { exitCode: 128, stdout: '', stderr: 'not a git repository' } }
      run.runs.push(e.argv)
      if (e.argv.includes('show')) return { value: { exitCode: 0, stdout: JSON.stringify({ result: { places: [{ title: 'Fix the parser' }] } }), stderr: '' } }
      return { value: o.orcaFails ? { exitCode: 1, stdout: '', stderr: 'no such worktree' } : { exitCode: 0, stdout: '{}', stderr: '' } }
    })
  }

  const origin = { kind: o.origin ?? 'user' }
  on('classic.PostToolBatch', () => ({ additionalContext: ['existing'] }))
  on('classic.SessionStart', () => ({}))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  if (o.resume) await $.classic.SessionStart({ source: 'resume', ...o.resume })
  run.sends.push(await $.prompt.submit({ text: o.first ?? 'first', origin }))
  for (let i = 0; i < 8; i++) {
    for await (const _ of $.turn.step({ turnId: 't1', index: i, model, messageCount: 2 + i, ...(o.effort ? { effort: o.effort } : {}) })) { /* drain */ }
    if (o.batches) o.batches.push((await $.classic.PostToolBatch({ tool_calls: [] })).additionalContext)
  }
  await $.turn.complete({ turnId: 't1', answer: '', stopReason: 'end_turn' })
  await o.afterTurn?.()
  for (const text of o.texts ?? ['second', 'second again', 'third']) run.sends.push(await $.prompt.submit({ text, origin }))
  return run
}

const warnings = (r: Run) => r.logs.filter(l => l.startsWith('handoff-meter'))
const drops = (r: Run) => r.sends.filter(x => x.drop)

test('a 40k session raises nothing', async ($, on) => {
  const r = await session($, on, { ctx: 40000 })
  expect(warnings(r).length + drops(r).length).toBe(0)
  expect(r.statuses.filter(Boolean).length).toBe(0)
})

test('no dialog: a 250k send is held once with the figures, and travels with the next send', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000 })
  expect(r.sends[0]?.drop).toContain('handoff-meter: context 250k')
  expect(r.sends[0]?.drop).toContain('carries your message along')
  // The held message goes first in the next send, and everything after it goes through.
  expect(r.sends.slice(1).map(x => x.text)).toEqual(['first\n\nsecond', 'second again', 'third'])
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

test('Hand off now: a new agent starts with the chat, the transcript and the message; nothing is sent here', async ($, on) => {
  // A new session: the first send goes through, a turn reaches 250k at high effort, the next send offers the handoff.
  const r = await session($, on, { ctx: 250000, effort: 'high', ask: 'Hand off now' })
  expect(r.sends[0]?.text).toBe('first')
  expect(r.asks.length).toBe(1)
  expect(r.asks[0]).toContain('context 250k')
  expect(r.sends[1]?.drop).toContain('handed off to a new agent in this workspace, with your message')
  expect(r.sends.slice(2).map(x => x.text)).toEqual(['second again', 'third'])
  const launch = r.runs.find(a => a.includes('launch'))!
  expect(launch.slice(1, 5)).toEqual(['agent', 'launch', '--agent', 'claude'])
  expect(launch.slice(-4)).toEqual(['--model', 'claude-opus-5-5', '--effort', 'high'])
  const prompt = launch[launch.indexOf('--prompt') + 1]!
  expect(prompt).toContain('U: please fix the parser')
  expect(prompt).not.toContain('Git state')
  expect(prompt).toContain('/t/session.jsonl')
  expect(prompt).toContain("The user's next message")
  expect(prompt.trimEnd().endsWith('second')).toBe(true)
})

test('Hand off now: the git state of this workspace travels with the prompt', async ($, on) => {
  const git = (args: string[]) => {
    if (args[0] === 'rev-parse') return { exitCode: 0, stdout: '/w\n', stderr: '' }
    if (args[0] === 'status') return { exitCode: 0, stdout: '## main...origin/main [ahead 2]\n M a.ts\n?? b.ts\n', stderr: '' }
    if (args[0] === 'log') return { exitCode: 0, stdout: 'abc1234 Fix the parser\n', stderr: '' }
  }
  const r = await session($, on, { ctx: 250000, effort: 'high', ask: 'Hand off now', git })
  const launch = r.runs.find(a => a.includes('launch'))!
  const prompt = launch[launch.indexOf('--prompt') + 1]!
  expect(prompt).toContain('Git state at handoff')
  expect(prompt).toContain('/w | main [ahead 2] | HEAD abc1234 Fix the parser | dirty: M a.ts, ?? b.ts')
})

test('a cold 60k context is asked about though the saving is small', async ($, on) => {
  const clock = mock.clock(on)
  const r = await session($, on, { ctx: 60000, ctxs: [30000, 60000, 60000, 60000, 60000, 60000, 60000, 60000], afterTurn: () => clock.advance(7_200_000) })
  expect(r.sends[1]?.drop).toContain('context 60k (cache cold):')
})

test('Hand off now: a clean repository is left out of the prompt', async ($, on) => {
  const git = (args: string[]) => {
    if (args[0] === 'rev-parse') return { exitCode: 0, stdout: '/w\n', stderr: '' }
    if (args[0] === 'status') return { exitCode: 0, stdout: '## main\n', stderr: '' }
    if (args[0] === 'log') return { exitCode: 0, stdout: 'abc1234 Fix the parser\n', stderr: '' }
  }
  const r = await session($, on, { ctx: 250000, ask: 'Hand off now', git })
  const launch = r.runs.find(a => a.includes('launch'))!
  expect(launch[launch.indexOf('--prompt') + 1]!.includes('Git state')).toBe(false)
})

test('the first send of a resumed cold session is asked about', async ($, on) => {
  mock.clock(on)
  const r = await session($, on, { ctx: 150000, resume: { context_tokens: 150000, seconds_since_last_response: 18000, model: 'claude-opus-5-5' } })
  expect(r.sends[0]?.drop).toContain('context 150k (cache cold):')
})

test('a resume the host calls expired counts as cold without a time', async ($, on) => {
  mock.clock(on)
  const r = await session($, on, { ctx: 150000, resume: { context_tokens: 150000, prompt_cache_likely_expired: true } })
  expect(r.sends[0]?.drop).toContain('context 150k (cache cold):')
})

test('a resume within the cache lifetime is not asked about as cold', async ($, on) => {
  mock.clock(on)
  const r = await session($, on, { ctx: 150000, resume: { context_tokens: 150000, seconds_since_last_response: 60 } })
  expect((r.sends[0]?.drop ?? '').includes('cache cold')).toBe(false)
})

const MIN = 60_000
// Another mod that pings as keepwarm does, raised here by a command of its own.
const PINGER = {
  plugins: [{
    name: 'pinger',
    register(on: any) {
      on('command.run', { command: 'ping-probe' }, async ($: any) => { await $.model.fork({ prompt: 'ping' }); return { text: '' } })
    },
  }],
}
const toasting = (on: any, toasts: string[]) => on('ui.toast', (_: unknown, e: any) => { toasts.push(e.text); return { value: undefined } })

test('5 minutes before the cache expires, a toast and the status say so, once', async ($, on) => {
  const clock = mock.clock(on)
  const toasts: string[] = []
  toasting(on, toasts)
  const r = await session($, on, { ctx: 150000, texts: [] })
  await clock.advance(54 * MIN)
  expect(toasts.length).toBe(0)
  await clock.advance(MIN)
  expect(toasts.length).toBe(1)
  expect(toasts[0]).toContain('cache cools in 5m')
  expect(r.statuses.at(-1)).toContain('cache cools in 5m')
  await clock.advance(30 * MIN)
  expect(toasts.length).toBe(1)
})

test('a keepwarm ping restarts the countdown', PINGER, async ($, on) => {
  const clock = mock.clock(on)
  const toasts: string[] = []
  toasting(on, toasts)
  on('model.fork', () => ({ value: { isAnswered: true, text: 'ok' } }))
  await session($, on, { ctx: 150000, texts: [] })
  await clock.advance(50 * MIN)
  await $.command.run({ command: 'ping-probe', args: '' })
  await clock.advance(54 * MIN)
  expect(toasts.length).toBe(0)
  await clock.advance(MIN)
  expect(toasts.length).toBe(1)
})

test('a small context gets no cooling warning', async ($, on) => {
  const clock = mock.clock(on)
  const toasts: string[] = []
  toasting(on, toasts)
  await session($, on, { ctx: 40000, texts: [] })
  await clock.advance(59 * MIN)
  expect(toasts.length).toBe(0)
})

test('a cache used a moment ago is warm', async ($, on) => {
  const clock = mock.clock(on)
  const r = await session($, on, { ctx: 150000, afterTurn: () => clock.advance(60_000) })
  expect(r.sends[1]?.drop).toContain('context 150k:')
})

test('after two hours away the cache counts as cold, and the handoff pays at once', async ($, on) => {
  const clock = mock.clock(on)
  const r = await session($, on, { ctx: 150000, afterTurn: () => clock.advance(7_200_000) })
  expect(r.sends[1]?.drop).toContain('context 150k (cache cold):')
  expect(r.sends[1]?.drop).toContain('pays for itself at once')
})

test('a handed-in session records the handoff prompt and the re-reading, not a fresh start', async ($, on) => {
  const r = await session($, on, { ctx: 40000, first: 'Continue work from a prior Claude Code session (handed off by handoff-meter)', ctxs: [36000, 40000, 45000, 50000, 52000, 55000, 58000, 60000] })
  // baseline 30k (default): the first request of 36k holds a 6k prompt; the first turn read 60k - 36k = 24k more.
  expect(r.store.get('notes')).toEqual([6000])
  expect(r.store.get('rereads')).toEqual([24000])
  expect(r.store.get('baselines')).toBe(undefined)
})

test('Carry on here: the message goes through and the warning counts as seen', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Carry on here' })
  expect(r.sends.map(x => x.text)).toEqual(['first', 'second', 'second again', 'third'])
  expect(r.asks.length).toBe(1)
  expect(r.runs.length).toBe(0)
})

test('Carry on, mute: the message goes through and nothing asks again', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Carry on, mute handoff-meter' })
  expect(drops(r).length).toBe(0)
  expect(r.asks.length).toBe(1)
  expect(r.statuses.at(-1)).toBe(undefined)
})

test('a failed launch keeps the message unsent and says why', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Hand off now', orcaFails: true })
  expect(r.sends[0]?.drop).toContain('the handoff failed (no such worktree)')
  expect(r.sends[1]?.text).toBe('first\n\nsecond')
})

test('withHeld: the held message goes first, never twice', async () => {
  expect(withHeld(null, 'b')).toBe('b')
  expect(withHeld('a', 'b')).toBe('a\n\nb')
  expect(withHeld('a', ' a ')).toBe(' a ')
  expect(withHeld('a', '')).toBe('a')
})

test('a held message goes back in the prompt box; sending it unchanged sends it once', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, fill: true, texts: ['first', 'second'] })
  expect(r.fills).toEqual(['first'])
  expect(r.sends[0]?.drop).toContain('back in the prompt box')
  expect(r.sends.slice(1).map(x => x.text)).toEqual(['first', 'second'])
})

test("text typed under the dialog's Other is sent here with the message", async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'also check the tests' })
  expect(r.sends[0]?.text).toBe('first\n\nalso check the tests')
  expect(r.runs.length).toBe(0)
  expect(r.asks.length).toBe(1)
})

const settle = () => new Promise(r => setTimeout(r, 20))

test('Hand off, close: an Orca terminal agent closes its own tab after the handoff', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Hand off, close this agent', env: { ORCA_TERMINAL_HANDLE: 'term_x' } })
  await settle()
  expect(r.sends[0]?.drop).toContain('Closing this tab.')
  const verbs = r.runs.map(a => a.slice(1, 3).join(' '))
  expect(verbs).toEqual(['agent launch', 'terminal close'])
  expect(r.runs[1]).toContain('term_x')
  expect(r.runs[1]).toContain('--tab')
})

test('Hand off, close: an Orca chat is renamed and its session ended', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Hand off, close this agent', env: { ORCA_AGENT_SESSION_ID: 'sess1' }, hasExit: true })
  await settle()
  expect(r.sends[0]?.drop).toContain('Ending this session')
  const rename = r.runs.find(a => a.includes('rename'))!
  expect(rename.slice(rename.indexOf('--session'), rename.indexOf('--session') + 4)).toEqual(['--session', 'sess1', '--name', '(handed off) Fix the parser'])
  expect(r.commands).toEqual(['exit'])
})

test('Hand off, close: with no /exit the chat is only renamed', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Hand off, close this agent', env: { ORCA_AGENT_SESSION_ID: 'sess1' } })
  await settle()
  expect(r.sends[0]?.drop).toContain('close its tab when you are done')
  expect(r.commands.length).toBe(0)
})

test('Hand off, close: outside Orca nothing is closed', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Hand off, close this agent' })
  await settle()
  expect(r.sends[0]?.drop).toContain('not running in Orca')
  expect(r.runs.filter(a => a.includes('close') || a.includes('rename')).length).toBe(0)
})

// Orca orchestration and wrap-up (2026-12-18: five workers and their coordinator were asked at a restart checkpoint
// and handed off, which broke their orchestration identity).
const launchPrompt = (r: Run) => { const l = r.runs.find(a => a.includes('launch')); return l ? l[l.indexOf('--prompt') + 1]! : '' }
const DISPATCH = "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour coordinator's Orca session ID is: orca_session_id:5f93\nYour task ID is: task_49575457ede5"
const MAIL = 'You have 1 orchestration message (msg_rest_13dce). Run `orca orchestration check --run run_7a31`.'

test('the dialog offers Carry on here first, so a default answer carries on', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Carry on here' })
  const labels = (r.options[0] ?? []).map((x: any) => (typeof x === 'string' ? x : x.label))
  expect(labels[0]).toBe('Carry on here')
})

test('a wrap-up prompt is never asked about, even on a big context, and is priced at one turn', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Hand off now', first: 'RESTART REQUEST: commit, write progress.md and report with worker_done.', texts: [] })
  expect(r.asks.length).toBe(0)
  expect(drops(r).length).toBe(0)
  expect(r.runs.length).toBe(0)
  const st = await $.command.run({ command: 'handoff-meter', args: 'status' } as any)
  expect(st.text).toContain('(1 while wrapping up)')
})

test('a cold cache does not make a wrap-up prompt ask', async ($, on) => {
  const clock = mock.clock(on)
  // No dialog mock: an ask would show as a held (dropped) send.
  const r = await session($, on, { ctx: 150000, texts: ['checkpoint now, then /exit'], afterTurn: () => clock.advance(7_200_000) })
  expect(drops(r).length).toBe(0)
  expect(warnings(r)[0]).toContain('(cache cold)')
  expect(warnings(r)[0]).toContain('wraps the session up')
})

test('after a wrap-up, ordinary sends are asked about again', async ($, on) => {
  const r = await session($, on, { ctx: 250000, ask: 'Carry on here', texts: ['wrap up and checkpoint', 'ok', 'now fix the parser', 'and the tests'] })
  expect(r.asks.length).toBe(1)
})

test('agent mail in an Orca chat (origin sdk) is never held nor asked about', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, origin: 'sdk', ask: 'Hand off now', first: MAIL })
  expect(r.asks.length).toBe(0)
  expect(drops(r).length).toBe(0)
  expect(r.runs.length).toBe(0)
})

test('an orchestration worker is never asked and never handed off, only logged', async ($, on) => {
  const r = await session($, on, { ctx: 250000, origin: 'sdk', ask: 'Hand off, close this agent', first: DISPATCH, env: { ORCA_TERMINAL_HANDLE: 'term_w' }, texts: ['keep going on Genesis', 'and Exodus'] })
  expect(r.asks.length).toBe(0)
  expect(drops(r).length).toBe(0)
  expect(r.runs.length).toBe(0)
  expect(warnings(r)[0]).toContain('Orca orchestration run')
})

test('a coordinator is recognised by its orca orchestration commands', async ($, on) => {
  const toolUses = [{ tool_use_id: 'u1', tool: 'Bash', input: { command: '/Applications/Orca.app/Contents/Resources/bin/orca orchestration run-create --json' } }]
  const r = await session($, on, { ctx: 250000, ask: 'Hand off now', toolUses })
  expect(r.asks.length).toBe(0)
  expect(r.runs.length).toBe(0)
})

test('a resumed worker is recognised from its transcript', async ($, on) => {
  const transcript = ['x', said('user', DISPATCH), said('assistant', 'On it.')].join('\n')
  const r = await session($, on, { ctx: 250000, resumed: 250000, origin: 'sdk', ask: 'Hand off now', env: { ORCA_AGENT_SESSION_ID: 's1' }, transcript })
  expect(r.asks.length).toBe(0)
  expect(drops(r).length).toBe(0)
})

test('outside Orca a transcript mentioning orchestration changes nothing', async ($, on) => {
  const transcript = ['x', said('user', DISPATCH)].join('\n')
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Carry on here', transcript })
  expect(r.asks.length).toBe(1)
})

test('/handoff-meter handoff refuses in an orchestration run unless forced, and then warns the new agent', async ($, on) => {
  const r = await session($, on, { ctx: 250000, origin: 'sdk', ask: 'Carry on here', first: DISPATCH, texts: [] })
  const refused = await $.command.run({ command: 'handoff-meter', args: 'handoff' } as any)
  expect(refused.text).toContain('not handing off')
  expect(r.runs.length).toBe(0)
  await $.command.run({ command: 'handoff-meter', args: 'handoff --force go on' } as any)
  const p = launchPrompt(r)
  expect(p).toContain('Orca orchestration: the prior session was a worker or coordinator')
  expect(p).toContain('`orca orchestration run-use`')
  expect(p.trimEnd().endsWith('go on')).toBe(true)
})

test('a handoff in an Orca workspace tells the new agent it is not the original worker', async ($, on) => {
  const r = await session($, on, { ctx: 250000, resumed: 250000, ask: 'Hand off now', env: { ORCA_AGENT_SESSION_ID: 'sess1' } })
  const p = launchPrompt(r)
  expect(p).toContain('Orca: you are a new agent, not the prior session.')
  expect(p).toContain('worker_done')
})

test('handoffPrompt outside Orca says nothing of orchestration', async () => {
  expect(handoffPrompt('/t', 'U: a', '').includes('orchestration')).toBe(false)
})

test('orchestratedTranscript: a dispatch in the head, a command or agent mail in the tail', async () => {
  expect(orchestratedTranscript('"You are a dispatched worker."', '')).toBe(true)
  expect(orchestratedTranscript('', '{"command":"orca orchestration check --run r"}')).toBe(true)
  expect(orchestratedTranscript('', 'You have 2 orchestration messages')).toBe(true)
  expect(orchestratedTranscript('please fix the parser', 'orca agent launch')).toBe(false)
})

test('status names the orchestration and the last origin', async ($, on) => {
  await session($, on, { ctx: 250000, origin: 'sdk', ask: 'Carry on here', first: DISPATCH, texts: [] })
  const st = await $.command.run({ command: 'handoff-meter', args: 'status' } as any)
  expect(st.text).toContain('orchestration run: never asks')
  expect(st.text).toContain("last prompt's origin: sdk")
})

test('question is short, has no em dashes, and includes progress recommendation when available', async () => {
  const q = question(116000, 10, estimate(116000, 30000, 8, 10, OPUS))
  expect(q).toContain('context 116k')
  expect(q).toMatch(/Handoff pays off after >\d+ turns?/)
  expect(q).not.toContain('—')
  expect(q.length < 130).toBe(true)

  const cold = question(150000, 10, estimate(150000, 30000, 8, 10, OPUS, 3000, 25000, true), null, true)
  expect(cold).toContain('(cache cold)')
  expect(cold).toContain('cheaper even for 1 turn')
  expect(cold).not.toContain('—')

  const rec = question(250000, 6, estimate(250000, 30000, 8, 6, OPUS), { turns: 6, wrappingUp: false, reason: '3 files left to edit' })
  expect(rec).toContain('~6 turns left (3 files left to edit)')
  expect(rec).toContain('Handoff recommended:')
  expect(rec).not.toContain('—')
})

test('progressSnapshot keeps goal, latest todos/tasks, recent chat and pending message', async () => {
  const snap = progressSnapshot([
    { role: 'user', text: 'Refactor the parser and tests', toolUses: [] },
    { role: 'assistant', text: 'Updated parser.', toolUses: [{ tool: 'TodoWrite', input: { todos: [{ content: 'Refactor parser', status: 'completed' }, { content: 'Fix tests', status: 'in_progress' }] }, tool_use_id: '1' }] },
  ], 'run the suite and commit')
  expect(snap).toContain('Goal: Refactor the parser and tests')
  expect(snap).toContain('[completed] Refactor parser')
  expect(snap).toContain('[in_progress] Fix tests')
  expect(snap).toContain('Pending user message: run the suite and commit')

  const taskSnap = progressSnapshot([
    { role: 'assistant', text: '', toolUses: [
      { tool: 'TaskCreate', input: { subject: 'Edit foo.ts' }, tool_use_id: 'a' },
      { tool: 'TaskUpdate', input: { taskId: '1', status: 'completed' }, tool_use_id: 'b' },
    ] },
  ], 'done?')
  expect(taskSnap).toContain('[completed] Edit foo.ts')
})

test('parseProgress parses JSON, clamps turns, treats 1 turn as wrapping up and strips em dashes', async () => {
  expect(parseProgress('```json\n{"turns": 1, "wrappingUp": false, "reason": "final check — almost done."}\n```')).toEqual({
    turns: 1,
    wrappingUp: true,
    reason: 'final check, almost done',
  })
  expect(parseProgress('{"turns": 50, "wrappingUp": false, "reason": "big refactor"}')).toEqual({
    turns: 20,
    wrappingUp: false,
    reason: 'big refactor',
  })
  expect(parseProgress('not json')).toBe(null)
})

test('progress check skips dialog when wrapping up, even on a cold cache', async ($, on) => {
  on('session.messages', () => ({ value: [
    { role: 'user', text: 'Fix bug', toolUses: [] },
    { role: 'assistant', text: 'All tests pass, ready to commit.', toolUses: [] },
  ] }))
  on('model.complete', () => ({ value: { isAnswered: true, text: '{"turns": 1, "wrappingUp": true, "reason": "final commit only"}' } as any }))
  const r = await session($, on, {
    ctx: 250000,
    ask: 'Carry on here',
    resume: { context_tokens: 250000, prompt_cache_likely_expired: true },
    first: 'commit and push',
    texts: [],
  })
  expect(r.asks.length).toBe(0)
  expect(r.sends[0]?.text).toBe('commit and push')
  expect(warnings(r).length).toBe(0)
})

test('progress check skips dialog when remaining turns do not pay off, then asks if work expands', async ($, on) => {
  on('session.messages', () => ({ value: [{ role: 'user', text: 'Small fix', toolUses: [] }] }))
  const replies = [
    '{"turns": 2, "wrappingUp": false, "reason": "one small edit left"}',
    '{"turns": 8, "wrappingUp": false, "reason": "new feature across 5 files"}',
  ]
  let idx = 0
  on('model.complete', () => ({ value: { isAnswered: true, text: replies[idx++] ?? replies[1]! } as any }))
  // At 150k warm on Opus 5.5, breakEven is 4 turns: 2 turns left skips, 8 turns left asks with recommendation.
  const r = await session($, on, {
    ctx: 150000,
    ask: 'Carry on here',
    texts: ['just tweak that label', 'now add dark mode across all pages'],
  })
  expect(r.asks.length).toBe(1)
  expect(r.asks[0]).toContain('~8 turns left (new feature across 5 files)')
  expect(r.asks[0]).toContain('Handoff recommended:')
  expect(warnings(r).length).toBe(0)
})

test('progress check falls back cleanly when model.complete is unavailable', async ($, on) => {
  on('model.complete', () => ({ value: { isAnswered: false, reason: 'api-error' } as any }))
  const r = await session($, on, { ctx: 250000, ask: 'Carry on here', texts: ['continue'] })
  expect(r.asks.length).toBe(1)
  expect(r.asks[0]).toContain('context 250k.')
  expect(r.asks[0]).toContain('Handoff pays off after >')
})

test('context warning preserves other hooks and rearms below 75%', async ($, on) => {
  const batches: string[][] = []
  await session($, on, { ctx: 900000, ctxs: [849999, 850000, 900000, 750000, 850000, 749999], batches, texts: [] })
  expect(batches.map(b => b.length)).toEqual([1, 2, 1, 1, 1, 1, 2, 1])
  expect(batches[1][0]).toBe('existing')
  expect(batches[1][1].includes('85%')).toBe(true)
})

test('manual pruning keeps latest text, skips errors, media, other files and mixed rows', async ($, on) => {
  const rows: any[] = []
  for (const id of ['old', 'error', 'media', 'other', 'mixed', 'changed', 'new']) {
    rows.push({ role: 'assistant', text: '', toolUses: [{ tool: 'Read', input: { file_path: id === 'other' ? '/b' : '/a' }, tool_use_id: id }] })
    rows.push({ role: 'user', text: id === 'mixed' ? 'keep' : '', toolUses: [], toolResults: [{
      tool_use_id: id, isError: id === 'error', result: { type: id === 'media' ? 'image' : 'text' }, text: (id === 'changed' ? 'y' : 'x').repeat(5000),
    }] })
  }
  const result = await $.session.compact({ trigger: 'manual', instructions: 'hm-prune', messages: rows })
  expect(result.messages.slice(2)).toEqual(rows.slice(2))
  expect(result.messages[1].toolResults[0].tool_use_id).toBe('old')
  expect(result.messages[1].toolResults[0].text.includes('new')).toBe(true)
  expect(pruneReads(result.messages)).toBe(null)
  expect(rows[1].toolResults[0].text.length).toBe(5000)
})

function repeatedReads(size: number) {
  return ['first', 'second'].flatMap(id => [
    { role: 'assistant', text: '', toolUses: [{ tool: 'Read', input: { file_path: '/src' }, tool_use_id: id }] },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, isError: false, result: { type: 'text' }, text: 'a'.repeat(size) }] },
  ])
}

test('cold cache with substantial savings prunes and allows restoring the original text', async ($, on) => {
  const clock = mock.clock(on)
  const messages = repeatedReads(510000)
  on('ui.toast', () => ({ value: undefined }))
  // The host enriches the plugin call with the current transcript and trigger.
  on('session.compact', (_: unknown, e: any) => e.trigger ? { skip: 'unexpected fallback' } : $.session.compact({ trigger: 'plugin', instructions: e.instructions, messages }))
  on('session.messages', () => ({ value: messages }))
  const r = await session($, on, { ctx: 850000, texts: ['continue coding'], afterTurn: () => clock.advance(7200000) })
  expect(r.logs.some(l => l.includes('pruned duplicate'))).toBe(true)

  const compact = await $.session.compact({ trigger: 'manual', instructions: 'hm-prune', messages })
  const restored = await $.session.compact({ trigger: 'manual', instructions: 'hm-restore', messages: compact.messages })
  expect(restored.messages).toEqual(messages)
})

for (const [ctx, size, delay] of [[849999, 510000, 7200000], [850000, 490000, 7200000], [850000, 510000, 0]]) {
  test('skip auto pruning for ' + [ctx, size, delay].join('/'), async ($, on) => {
    const clock = mock.clock(on)
    on('session.messages', () => ({ value: repeatedReads(size) }))
    const r = await session($, on, { ctx, texts: ['continue coding'], afterTurn: () => clock.advance(delay) })
    expect(r.logs.some(l => l.includes('prun'))).toBe(false)
  })
}
