# handoff-meter for Claude Code

**Tells you when carrying on in a long conversation costs more than handing off to a fresh agent.**

A Claude Code mod in the spirit of [cache-tax](https://github.com/karanb192/claude-code-mods). Before a send, once the cache is cold on a context of 50k tokens or more, or once handing off to a fresh agent would be cheaper over the next few turns, it holds that send and asks:

> handoff-meter: context 250k: the next 10 turns here ≈ $4.00; handing off ≈ $1.55 (saves ~$2.45, pays for itself after 2 turns). Hand off to a fresh agent?
>
> **Hand off now** · **Hand off, close this agent** · **Carry on here** · **Carry on, mute handoff-meter**

- **Hand off now** starts a new Claude Code agent in the same Orca workspace (`orca agent launch`), on the same model and effort, as Orca's "hand off to another agent" button does. Its first prompt holds a lean excerpt of the chat (at most 5,000 characters: your first request, your latest messages, the agent's last answer and the first line of earlier ones; no tool calls, code blocks or pastes), the path to this session's full transcript, and the message you had just typed, which is not sent here. This session stays open.
- **Hand off, close this agent** does the same, then closes this one. In an Orca terminal its tab closes. Orca can't close a chat from outside, so a chat is renamed "(handed off) …" and its session is ended with `/exit`, leaving you to close the tab.
- **Carry on here** sends your message.
- Typing your own answer under **Other** carries on here and sends that text along with your message.
- **Carry on, mute** sends it and turns the meter off (`/handoff-meter unmute` turns it back on).

Whatever you choose, it does not ask again until the saving doubles. If the dialog is dismissed, or a handoff fails, the send is held with the figures: the message goes back in the prompt box where it can be, and whatever you send next carries it along, so it is never lost. The status line shows `hand off saves ~$X` while handing off is the cheaper road.

Five minutes before the cache expires on a context of 50k tokens or more, a toast and the status line say so; nothing is blocked. A ping that forks the conversation, such as cache-tax's `keepwarm`, restarts the countdown, so a held cache stays quiet. `mute` turns this off too.

Hand off needs [Orca](https://onorca.dev) (its `orca` command). Without it, use whatever handoff your setup has.

## Install

```sh
/plugin install handoff-meter --marketplace janvier-s/handoff-meter
```

Needs Claude Code with mods (2.1.287 or later).

## How it decides

Carrying on, each request of each turn re-reads the whole context from the prompt cache:

```
continue = H × N × context × cache-read price   [+ context × (write − read) when the cache is cold]
```

The cache is cold once the last request is older than the lifetime its writes were given (5 minutes or 1 hour), or an hour whatever it was. The warning then says "(cache cold)", and a handoff can pay for itself at once.

Handing off writes nothing from this context: the new agent's prompt is built from the transcript file, not written by this agent. The fresh agent writes its starting context (system prompt, tools, the handoff prompt and the files it re-reads) to the cache once and re-reads that smaller context instead:

```
handoff = fresh × write + H × N × fresh × read
fresh   = baseline + handoff prompt + re-reading
```

- **H**: the turns you expect to keep going (default 10, `/handoff-meter horizon`).
- **N**: requests per turn, the median of the last 10 turns, so one heavy turn (a scan of 40 requests) does not skew it. Effort level changes this, never the per-token price.
- **context**: the prompt size of this agent's latest request, so the whole conversation as it stands; subagents and a turn's total usage don't count.
- **baseline**: a fresh session's first context, the median of the last 5 sessions, so one big first message does not skew it.
- **handoff prompt** and **re-reading**: measured in sessions a handoff opened (by this mod or Orca's button): the first request over the baseline, and what the first turn read beyond it; medians of the last 5 (3k and 25k until measured).

Prices are list prices for Fable 5.2 / 5.1 / 5, Mythos, Opus 5.5 / 5 / 4.x, Sonnet 5.5 / 5 / 4.6 and Haiku 5.5 (with its long-prompt tier past 100k) / 4.5. They are API-equivalent costs, not extra subscription charges.

## Commands

| Command | What it does |
| --- | --- |
| `/handoff-meter status` | The figures and the verdict for this conversation |
| `/handoff-meter handoff [message]` | Hand off now, whatever the figures say, optionally with a first message |
| `/handoff-meter handoff-close [message]` | The same, then close this agent |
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
