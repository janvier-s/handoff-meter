# handoff-meter for Claude Code

**Tells you when carrying on in a long conversation costs more than handing off to a fresh agent.**

A Claude Code mod in the spirit of [cache-tax](https://github.com/karanb192/claude-code-mods). Before a send, once handing off to a fresh agent would be cheaper over the next few turns, it holds that send and asks:

> handoff-meter: context 250k: the next 10 turns here ≈ $4.00; handing off ≈ $1.55 (saves ~$2.45, pays for itself after 2 turns). Hand off to a fresh agent?
>
> **Hand off now** · **Carry on here** · **Carry on, mute handoff-meter**

- **Hand off now** starts a new Claude Code agent in the same Orca workspace (`orca agent launch`), on the same model and effort, as Orca's "hand off to another agent" button does. Its first prompt holds the recent chat (about 10k tokens: what was said, with a mark for each tool call), the path to this session's full transcript, and the message you had just typed, which is not sent here. This session stays open.
- **Carry on here** sends your message.
- **Carry on, mute** sends it and turns the meter off (`/handoff-meter unmute` turns it back on).

Whatever you choose, it does not ask again until the saving doubles. If the dialog is dismissed, the send is stopped once with the figures, and sending again goes through. The status line shows `hand off saves ~$X` while handing off is the cheaper road.

Hand off needs [Orca](https://onorca.dev) (its `orca` command). Without it, use whatever handoff your setup has.

## Install

```sh
/plugin install handoff-meter --marketplace janvier-s/handoff-meter
```

Needs Claude Code with mods (2.1.287 or later).

## How it decides

Carrying on, each request of each turn re-reads the whole context from the prompt cache:

```
continue = H × N × context × cache-read price
```

Handing off, this agent writes a note (one request over the context, plus the note), then a fresh agent writes its starting context (system prompt, tools, the note and the files it re-reads) to the cache once and re-reads that smaller context instead:

```
handoff = context × read + note × output + fresh × 1h-write + H × N × fresh × read
fresh   = baseline + 4k note + 25k re-reading
```

- **H**: the turns you expect to keep going (default 10, `/handoff-meter horizon`).
- **N**: requests per turn, measured as you work. Effort level changes this, never the per-token price.
- **context**: measured from each response.
- **baseline**: a fresh session's first context, measured and kept across sessions.

A cold cache costs the same rewrite on both sides (the note is written from this context), so it cancels out.

Prices are list prices for Fable 5.2 / 5.1 / 5, Mythos, Opus 5.5 / 5 / 4.x, Sonnet 5.5 / 5 / 4.6 and Haiku 5.5 (with its long-prompt tier past 100k) / 4.5. They are API-equivalent costs, not extra subscription charges.

## Commands

| Command | What it does |
| --- | --- |
| `/handoff-meter status` | The figures and the verdict for this conversation |
| `/handoff-meter handoff [message]` | Hand off now, whatever the figures say, optionally with a first message |
| `/handoff-meter horizon 10` | How many more turns you expect to work |
| `/handoff-meter guard warn` | Show the figures without asking or stopping the send |
| `/handoff-meter guard refuse` | Ask before the send (the default) |
| `/handoff-meter mute` / `unmute` | Turn the warning off or on |

A prompt no person sent (a task notification, a scheduled trigger) is never stopped, only warned about.

## Development

```sh
claude plugin validate .
claude plugin test .
```

## Licence

MIT
