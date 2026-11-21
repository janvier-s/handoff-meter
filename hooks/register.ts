import type { EngineInterface, Register } from 'claude-code'

// handoff-meter: says, before a send, when carrying on in this context would cost more over the next few turns
// than handing off to a fresh agent (Orca's "hand off to another agent" button).
//
// Carrying on, each request of each turn re-reads the whole context from the cache:
//   continue = H * N * ctx * read
// Handing off, this agent first writes the note (one request over the context, plus the note's output), then a
// fresh agent writes its own starting context (system prompt + tools + the note + the files it re-reads) to the
// cache once and re-reads that smaller context instead:
//   handoff  = ctx * read + NOTE * out + fresh * write + H * N * fresh * read
// where fresh = baseline + NOTE + REREAD. A cold cache costs the same rewrite of ctx on both sides (the note
// is written from this context too), so it cancels out and is left out of both.
// H = turns you expect to keep going, N = requests per turn (measured), ctx = this context (measured),
// baseline = a fresh session's first context (measured, kept across sessions).

const DEFAULT_HORIZON = 10
const DEFAULT_STEPS = 8
const DEFAULT_BASELINE = 30000
const NOTE_TOKENS = 4000
const REREAD_TOKENS = 25000
const MIN_SAVING_USD = 0.5
const LONG_PROMPT_TOKENS = 100000

const KEY_BASELINE = 'baseline'
const KEY_HORIZON = 'horizon'
const KEY_MUTED = 'muted'
const KEY_GUARD = 'guard'

// Prompts no person sent: a dropped one would be lost, so these are only warned about (as cache-tax does).
const UNATTENDED = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'coordinator', 'observer', 'observer-activity'])

// $ per million tokens, [cache read, 1h cache write, output]: list prices, November 2026. A 1h cache write is 2x the
// input price. Effort changes how many tokens a turn spends (measured below), never the price of one. More specific
// families first: a model id takes the first row it matches.
const PRICES: Array<[string | RegExp, number, number, number]> = [
  ['fable-5-2', 0.2, 16, 40],
  ['mythos-5-2', 0.2, 16, 40],
  ['fable-5-1', 0.25, 20, 50],
  ['mythos-5-1', 0.25, 20, 50],
  ['fable-5', 1, 20, 50],
  ['mythos-5', 1, 20, 50],
  ['opus-5-5', 0.2, 8, 20],
  ['opus-5', 0.5, 10, 25],
  [/opus-4(?:-[01])?(?:$|[^-\d]|-20\d{6})/, 1.5, 30, 75],
  ['opus-4', 0.5, 10, 25],
  ['sonnet-5-5', 0.1, 4, 10],
  ['sonnet-5', 0.2, 4, 10],
  ['sonnet', 0.3, 6, 15],
  ['haiku-5-5', 0.01, 0.2, 0.5],
  ['3-5-haiku', 0.08, 1.6, 4],
  ['haiku-3-5', 0.08, 1.6, 4],
  ['haiku', 0.1, 2, 5],
]
const LONG_PRICES: Array<[string, number, number, number]> = [['haiku-5-5', 0.05, 1, 2.5]]

export function priceOf(model: string | null, tokens: number): [number, number, number] | null {
  const m = (model ?? '').toLowerCase().replace(/[\s.]+/g, '-')
  if (tokens > LONG_PROMPT_TOKENS) for (const [f, r, w, o] of LONG_PRICES) if (m.includes(f)) return [r, w, o]
  for (const [f, r, w, o] of PRICES) if (typeof f === 'string' ? m.includes(f) : f.test(m)) return [r, w, o]
  return null
}

const usd = (n: number) => (n >= 10 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`)
const kt = (n: number) => `${Math.round(n / 1000)}k`

type Estimate = { cont: number; hand: number; saving: number; breakEven: number | null }

export function estimate(ctx: number, baseline: number, steps: number, horizon: number, price: [number, number, number]): Estimate {
  const [read, write, out] = price.map(p => p / 1e6) as [number, number, number]
  const fresh = baseline + NOTE_TOKENS + REREAD_TOKENS
  const perTurnHere = steps * ctx * read
  const perTurnFresh = steps * fresh * read
  const once = ctx * read + NOTE_TOKENS * out + fresh * write
  const cont = horizon * perTurnHere
  const hand = once + horizon * perTurnFresh
  const gain = perTurnHere - perTurnFresh
  return { cont, hand, saving: cont - hand, breakEven: gain > 0 ? Math.ceil(once / gain) : null }
}

type State = { guard: 'refuse' | 'warn'; dropped: boolean; ctx: number; model: string | null; steps: number; turnSteps: number; firstTurn: boolean; warnedAt: number; baseline: number; horizon: number; muted: boolean }

function current(s: State): Estimate | null {
  const price = priceOf(s.model, s.ctx)
  return s.ctx && price ? estimate(s.ctx, s.baseline, s.steps, s.horizon, price) : null
}

function line(s: State, e: Estimate): string {
  return `context ${kt(s.ctx)}: the next ${s.horizon} turns here ≈ ${usd(e.cont)}; handing off ≈ ${usd(e.hand)} (saves ~${usd(e.saving)}` +
    (e.breakEven != null ? `, pays for itself after ${e.breakEven} turn${e.breakEven === 1 ? '' : 's'})` : ')')
}

function refresh($: EngineInterface, s: State): void {
  const e = current(s)
  $.ui.status(e && e.saving > MIN_SAVING_USD && !s.muted ? `hand off saves ~${usd(e.saving)}` : undefined)
}

export const register: Register = on => {
  const s: State = { guard: 'refuse', dropped: false, ctx: 0, model: null, steps: DEFAULT_STEPS, turnSteps: 0, firstTurn: true, warnedAt: 0, baseline: DEFAULT_BASELINE, horizon: DEFAULT_HORIZON, muted: false }

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    const b = await $.store.get(KEY_BASELINE)
    if (typeof b === 'number' && b > 0) s.baseline = b
    const h = await $.store.get(KEY_HORIZON)
    if (typeof h === 'number' && h > 0) s.horizon = h
    s.muted = (await $.store.get(KEY_MUTED)) === true
    s.guard = (await $.store.get(KEY_GUARD)) === 'warn' ? 'warn' : 'refuse'
    s.model = await $.session.model()
    const u = await $.session.usage()
    s.ctx = u.context.tokens ?? 0
    s.firstTurn = !s.ctx
    s.warnedAt = 0
    await $.command.register({
      name: 'handoff-meter',
      description: 'When handing off beats carrying on: status, horizon <turns>, guard warn|refuse, mute, unmute (handoff-meter)',
      argumentHint: '[status | horizon 10 | guard warn | guard refuse | mute | unmute]',
      immediate: true,
    })
    refresh($, s)
    return r
  })

  on('command.run', { command: 'handoff-meter' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    if (words[0] === 'horizon') {
      const n = Number(words[1])
      if (!Number.isInteger(n) || n < 1) return { text: '/handoff-meter horizon takes a whole number of turns, such as 10' }
      s.horizon = n
      await $.store.set(KEY_HORIZON, n)
      s.warnedAt = 0
      refresh($, s)
      return { text: `horizon set to ${n} turns` }
    }
    if (words[0] === 'guard') {
      if (words[1] !== 'warn' && words[1] !== 'refuse') return { text: '/handoff-meter guard takes warn or refuse' }
      s.guard = words[1]
      await $.store.set(KEY_GUARD, s.guard)
      return { text: s.guard === 'refuse' ? 'guard set to refuse once: the send is dropped with the figures, the resend goes through' : 'guard set to warn: the send goes through with the figures shown' }
    }
    if (words[0] === 'mute' || words[0] === 'unmute') {
      s.muted = words[0] === 'mute'
      await $.store.set(KEY_MUTED, s.muted)
      refresh($, s)
      return { text: s.muted ? 'handoff-meter muted (the figures stay in /handoff-meter status)' : 'handoff-meter unmuted' }
    }
    const est = current(s)
    const verdict = !est
      ? 'no price for this model yet'
      : est.saving > 0
        ? `hand off: ${line(s, est)}`
        : `carry on: the next ${s.horizon} turns here ≈ ${usd(est.cont)}, handing off ≈ ${usd(est.hand)}`
    return {
      text: [
        `context      ${s.ctx ? kt(s.ctx) : 'not measured yet'}${s.model ? ` (${s.model})` : ''}`,
        `fresh start  ${kt(s.baseline)} + note ${kt(NOTE_TOKENS)} + re-reading ${kt(REREAD_TOKENS)}`,
        `requests     ~${s.steps.toFixed(1)} per turn`,
        `horizon      ${s.horizon} turns`,
        `guard        ${s.guard === 'refuse' ? 'refuse once (/handoff-meter guard warn to only show the figures)' : 'warn only (/handoff-meter guard refuse to be stopped once)'}`,
        `verdict      ${verdict}`,
      ].join('\n'),
    }
  })

  on('prompt.submit', async ($, e, next) => {
    s.turnSteps = 0
    if (s.muted || e.origin.kind === 'plugin' || typeof e.text !== 'string' || e.text.trimStart().startsWith('/')) return next(e)
    // The resend after a drop goes through, and counts as the warning seen.
    if (s.dropped) {
      s.dropped = false
      const est = current(s)
      if (est) s.warnedAt = est.saving
      return next(e)
    }
    const est = current(s)
    if (!est || est.saving <= MIN_SAVING_USD || est.saving < s.warnedAt * 2) return next(e)
    const text = `${line(s, est)}. Orca's hand-off button is the cheaper road from here.`
    const unattended = UNATTENDED.has(e.origin.kind)
    if (s.guard === 'warn' || unattended) {
      s.warnedAt = est.saving
      $.ui.log(`handoff-meter: ${text}${unattended ? ` Sending anyway, since this ${e.origin.kind} prompt cannot be sent again.` : ''}`)
      return next(e)
    }
    s.dropped = true
    return { drop: `handoff-meter: ${text} Send it again to carry on here.` }
  })

  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    const u = r.usage
    if (!e.agentId && u) {
      s.turnSteps++
      const tokens = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      if (tokens) s.ctx = tokens
      if (u.model) s.model = u.model
      // A fresh session's first request is what a handoff's new agent starts from.
      if (s.firstTurn && s.turnSteps === 1 && tokens > 0 && tokens < 150000) {
        s.baseline = tokens
        await $.store.set(KEY_BASELINE, tokens)
      }
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    if (s.turnSteps > 0) s.steps = s.steps * 0.7 + s.turnSteps * 0.3
    s.firstTurn = false
    refresh($, s)
    return r
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId) {
      const u = await $.session.usage()
      if (u.context.tokens) s.ctx = u.context.tokens
      s.warnedAt = 0
      refresh($, s)
    }
    return r
  })
}
