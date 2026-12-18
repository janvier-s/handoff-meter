# handoff-meter for Claude Code

**Tells you when carrying on in a long conversation costs more than handing off to a fresh agent.**

A Claude Code mod in the spirit of [cache-tax](https://github.com/karanb192/claude-code-mods). Before a send, once the cache is cold on a context of 50k tokens or more, or once handing off to a fresh agent would be cheaper over the next few turns, it holds that send and asks:

> handoff-meter: context 250k, ~6 turns left (3 files left to edit). Handoff recommended: breaks even after 2 turns, saves ~$1.45. Hand off?
>
> **Carry on here** · **Hand off now** · **Hand off, close this agent** · **Carry on, mute handoff-meter**

Before showing the dialog, it runs a fast Haiku side check on the goal, current task/todo list, recent chat and pending message to estimate how many turns remain. If the agent is wrapping up, checkpointing or has too few turns left to pay off, it silently skips the dialog. If the side check is unavailable, it falls back to a short break-even line.

**Carry on here** comes first, so anything that picks a default answer carries on.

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

- **H**: the turns you expect to keep going (default 10, `/handoff-meter horizon`). Before showing the dialog, the Haiku check estimates how many turns actually remain and re-prices on that number.
- **N**: requests per turn, the median of the last 10 turns, so one heavy turn (a scan of 40 requests) does not skew it. Effort level changes this, never the per-token price.
- **context**: the prompt size of this agent's latest request, so the whole conversation as it stands; subagents and a turn's total usage don't count.
- **baseline**: a fresh session's first context, the median of the last 5 sessions, so one big first message does not skew it.
- **handoff prompt** and **re-reading**: measured in sessions a handoff opened (by this mod or Orca's button): the first request over the baseline, and what the first turn read beyond it; medians of the last 5 (3k and 25k until measured).

Prices are list prices for Fable 5.2 / 5.1 / 5, Mythos, Opus 5.5 / 5 / 4.x, Sonnet 5.5 / 5 / 4.6 and Haiku 5.5 (with its long-prompt tier past 100k) / 4.5. They are API-equivalent costs, not extra subscription charges.

## Commands

| Command | What it does |
| --- | --- |
| `/handoff-meter status` | The figures and the verdict for this conversation |
| `/handoff-meter handoff [message]` | Hand off now, whatever the figures say, optionally with a first message (refused in an Orca orchestration run; `handoff --force` overrides) |
| `/handoff-meter handoff-close [message]` | The same, then close this agent |
| `/handoff-meter horizon 10` | How many more turns you expect to work |
| `/handoff-meter guard warn` | Show the figures without asking or stopping the send |
| `/handoff-meter guard refuse` | Ask before the send (the default) |
| `/handoff-meter mute` / `unmute` | Turn the warning off or on |
| `/compact hm-prune` | Replace older identical standalone `Read` results (>= 4096 chars) with references to the newest copy |
| `/compact hm-restore` | Restore text omitted by `hm-prune` while the newer copy is still in history |

A prompt no person sent (a task notification, a scheduled trigger, Orca agent mail) is never stopped, only warned about.

`/handoff-meter status` also shows whether an Orca orchestration run was seen and the origin of the last prompt.

## When it never asks

- **Orca orchestration workers and coordinators.** A dialog blocks an unattended worker ("Worker is waiting on a prompt"), and a handoff breaks the run: the new agent is not the Orca worker, so its `worker_done` is refused (`worker_identity_changed`, `missing_dispatch_id`), and a handed-off coordinator can take the run binding from the real one, which is still active. A session counts as part of a run once it shows any of these: a dispatched worker's first prompt ("You are a dispatched worker", a task ID), agent mail ("You have 1 orchestration message", "──── From: ORCA_SESSION_ID:"), or an `orca orchestration` command among its tool calls. In Orca, a resumed session's transcript is checked once for the same signs. In such a session the figures go to the log only. `/handoff-meter handoff` refuses there; `/handoff-meter handoff --force` hands off anyway.
- **Agent mail in an Orca chat.** An Orca chat is an Agent SDK host, so every prompt in it, the user's own typing included, arrives with origin `sdk`; the origin cannot tell mail from a person. Mail is recognised by its text and treated as unattended.
- **Wrap-up prompts and near-done sessions.** A prompt that explicitly asks to wrap up (a checkpoint, a restart request, `progress.md`, `worker_done`, `/exit`, "wrap up", "hand off") is skipped immediately, even on a cold cache, and priced at 1 turn. For other prompts that cross the threshold, a fast Haiku check inspects the recent conversation, task/todo state and pending message: if the session is wrapping up or the estimated remaining turns do not beat break-even, the dialog is silently skipped.

**Recommendation:** mute handoff-meter for orchestration runs (`/handoff-meter mute`, or disable the plugin for the day). The detection above is a safety net, not a guarantee: a worker it does not recognise is still asked.

## Handing off inside Orca

The handoff prompt tells the new agent that it is not the prior session. When the prior session was part of an orchestration run (or might have been), it is told not to run `orca orchestration run-use`, worker-start, worker-stop or worker_done, and to report with a plain status message to the coordinator and a file such as `progress.md`.

## Context pressure and duplicate reads

After a main-session tool batch, the model gets one advisory at 85% of the reported context window. It rearms below 75%, on clear or after completed compaction. Mute silences the advisory.

With this mod loaded, run `/compact hm-prune` to replace older copies of identical standalone Read text results (at least 4096 characters and identical arguments) with references to the newest copy. This changes active history and may invalidate cached input. No matching results skips compaction. Normal compaction is unchanged. Check that the updated mod is loaded first. Without it Claude treats hm-prune as ordinary summary instructions.

Automatic pruning is enabled by default. After a main turn reaches 75%, the meter checks for duplicate reads. At 85% or more, it schedules pruning only if estimated savings reach 10% of the entire window (five removed characters per token). It waits one cache lifetime after the turn, defaulting to an hour if unknown. The session must stay open. New work cancels the timer, and a cache refresh prevents the scheduled edit. The meter checks the duplicates again before applying changes. Muted sessions and recognized Orca orchestration runs skip automatic pruning. The pressure advisory can still appear during a busy turn.

Use `/compact hm-restore` while the reference and matching newer result are still present to restore omitted text. This cannot recover content lost to later summarization. Restoring can invalidate cached input. The meter estimates context after pruning until the next measured request.

## Development

```sh
claude plugin validate .
claude plugin test .
```

## Licence

MIT
