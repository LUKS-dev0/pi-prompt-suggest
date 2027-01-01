# pi-prompt-suggest

A [pi](https://pi.dev) extension that drafts possible **next prompts** for you.

After a turn settles, it asks a model for a few plausible next user messages
based on the conversation and shows them in a questionnaire-style picker:

| Key               | Action                                                                |
| ----------------- | --------------------------------------------------------------------- |
| `Enter`           | send the selected suggestion immediately                              |
| `Ctrl+Enter`      | fill the editor with it so you can edit before sending                |
| `Type something.` | inline input — type a custom reply (Enter sends, Shift+Enter newline) |
| `↑` / `↓`         | move between suggestions                                              |
| `Esc`             | dismiss (also cancels generation while it runs)                       |

The picker uses the same look as `@juicesharp/rpiv-ask-user-question` /
pi's built-in question example.

## Install

From npm:

```bash
pi install npm:pi-prompt-suggest
```

Straight from GitHub (no npm publish needed):

```bash
pi install git:github.com/LUKS-dev0/pi-prompt-suggest
```

Or load a local checkout without installing:

```bash
pi install ./pi-prompt-suggest
# or try it for one session:
pi -e ./pi-prompt-suggest
```

Built for pi 1.8's extension API. It only uses the host-provided packages
(`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`,
`@earendil-works/pi-tui`), declared as `peerDependencies`.

## Commands

| Command                                           | Description                                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `/suggest-toggle`                                 | turn auto-suggest after each turn on/off                                                                                             |
| `/suggest-model`                                  | pick the generator model: type-to-search list; **Tab** switches between the session's `enabledModels` scope and all available models |
| `/suggest-model <query>`                          | exact `provider/id`, `dynamic`, or a fuzzy search (1 match applies directly, several open the picker pre-filtered)                   |
| `/suggest-thinking [level]`                       | thinking level for generation: `off`, `minimal`, `low` (default), `medium`, `high`, `xhigh`, `max`                                   |
| `/suggest-context [full \| window [n]]`           | context mode (see below)                                                                                                             |
| `/suggest-detail [messages \| tools \| thinking]` | what counts in window mode                                                                                                           |
| `/suggest-max [n]`                                | how many suggestions to generate (1–10, default 3)                                                                                   |
| `/suggest-sentences [n]`                          | sentence cap per suggestion (1–30, default 5)                                                                                        |
| `/suggest-now`                                    | show suggestions for the current conversation right now                                                                              |

## Settings

Stored in `<agent dir>/prompt-suggest.json` where the agent dir is
`getAgentDir()` — `~/.pi/agent` by default, or whatever `--agent-dir` /
`PI_CODING_AGENT_DIR` points at.

```json
{
  "enabled": true,
  "mode": "dynamic",
  "thinking": "low",
  "context": "full",
  "windowSize": 6,
  "windowDetail": "messages",
  "maxSuggestions": 3,
  "maxSentences": 5
}
```

| Key              | Default      | Meaning                                                                     |
| ---------------- | ------------ | --------------------------------------------------------------------------- |
| `enabled`        | `true`       | auto-suggest after each settled turn                                        |
| `mode`           | `"dynamic"`  | generator model: `"dynamic"` (currently active session model) or `"static"` |
| `staticModel`    | —            | `"provider/id"` used when `mode` is `"static"`                              |
| `thinking`       | `"low"`      | reasoning level for generation (`"off"` disables it)                        |
| `context`        | `"full"`     | `"full"` or `"window"` (see below)                                          |
| `windowSize`     | `6`          | counted items kept in `window` mode                                         |
| `windowDetail`   | `"messages"` | what counts/is included in `window` mode                                    |
| `maxSuggestions` | `3`          | number of suggestions asked for and kept (1–10)                             |
| `maxSentences`   | `5`          | sentence cap per suggestion (1–30)                                          |

## Context modes

### `full` (default)

Sends the session's **whole loaded context** verbatim — the leading system
message (prompt sections + tool declarations), compaction summaries and all
messages as the model would see them — and appends one trailing instruction as
a user message.

The request reuses the session's identity so providers serve the conversation
from their prompt cache instead of re-reading it:

- `sessionId` = the session id (OpenAI `prompt_cache_key`, Anthropic cache
  session, Mistral `promptCacheKey`, and required header routing for OpenCode's
  `x-opencode-session`)
- `disableContinuation: true` so the side request never overwrites provider
  thread state
- `toolChoice: "none"` so the model doesn't try to act on the session's tools

Cache hits require the **dynamic** generator model (same model/provider as the
session). A static model is a different model, so it simply receives the full
context uncached — convenient with a cheap/fast model, but it pays full price
for the prompt.

### `window`

Rebuilds a small standalone prompt from the last N **counted** items of the
loaded conversation (oldest first):

| `windowDetail` | included / counted                                                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messages`     | user text + **final** assistant replies. An assistant message that calls tools is mid-round and is neither included nor counted — one user↔assistant exchange counts as 2 items. |
| `tools`        | adds assistant tool calls and tool-result messages; each counts as one item                                                                                                      |
| `thinking`     | adds the model's thinking blocks to those assistant messages                                                                                                                     |

Truncation: user text 1000 chars, assistant/tool text 2000 chars, tool call
arguments 400 chars.

## Prompts

The generator prompts are editable files in `<agent dir>/prompt-suggest/`,
read fresh on **every** generation — edits apply immediately, no reload:

| File               | Used as                                                     |
| ------------------ | ----------------------------------------------------------- |
| `prompt-window.md` | system prompt for `window` context mode                     |
| `prompt-full.md`   | trailing instruction for `full` context mode                |
| `prompt-custom.md` | appended to whichever of the two is used (empty by default) |

- Missing files are seeded from the built-in defaults on load; existing files
  are never overwritten.
- Empty or missing `prompt-window.md` / `prompt-full.md` falls back to the
  built-in default; an empty `prompt-custom.md` appends nothing.
- `{{maxSuggestions}}` and `{{maxSentences}}` in any of the three files are
  replaced from settings on each generation.

## Model selection notes

- The model picker lists only **available** models — providers with configured
  credentials. Credentials live in pi's auth store (`/login`).
- By default the picker shows the session's scoped models
  (`enabledModels` in settings / `--models`); press **Tab** to show every
  available model.
- `dynamic — current model` is always the first row.
- The `model` used for suggestion generation can be a paid model even when the
  cap looks free — `/suggest-model dynamic` uses whatever the session is on.
- **OpenCode Zen free models** (`opencode/*-free`, `opencode/big-pickle`):
  Zen's free tier is gated to the official OpenCode client, so requests from
  pi (a third-party client) get `429 FreeUsageLimitError` even with an OpenCode
  Go subscription. Use `opencode-go/*` models (enabled by the Go subscription)
  with an OpenCode Go key instead.
- When a generation fails, the notification includes the provider's error text.

## Cost & latency

- Auto-suggest adds **one extra model call per settled turn**. Turn it off with
  `/suggest-toggle`.
- `full` mode is cheap on input when the prompt prefix is cached, but still
  pays for output. `thinking` controls reasoning tokens; `off` is fastest.
- Suggestions are only generated when the editor is empty (so it won't fight
  with typing).

## Development

```
extensions/prompt-suggest.ts   the whole extension
package.json                   pi manifest (pi.extensions) + peer deps
```

The extension file loads through pi's jiti loader with the host's
`@earendil-works/*` modules aliased. To work on it locally, either point pi at
the checkout (`pi -e .`), or symlink the file into your agent's `extensions`
directory (pi resolves symlinks).

## License

AGPL-3.0-only — see [LICENSE](./LICENSE). Copyright © 2027 LUKS-dev0.
