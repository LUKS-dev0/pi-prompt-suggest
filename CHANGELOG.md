# Changelog

## [0.1.0] - 2027-01-01

Initial release.

### Added

- Auto-suggest after each settled turn (`agent_settled`), with a
  questionnaire-style picker: Enter sends, Ctrl+Enter fills the editor for
  editing, "Type something." for a free-form reply, Esc dismisses.
- Context modes: `full` (the session's whole loaded context, verbatim, reusing
  the session id and prompt prefix for provider prompt-cache hits) and `window`
  (the last N counted conversation items, with `messages` / `tools` /
  `thinking` detail levels).
- Editable prompt files in `<agent dir>/prompt-suggest/`
  (`prompt-window.md`, `prompt-full.md`, `prompt-custom.md`), read fresh on
  every generation, with `{{maxSuggestions}}` and `{{maxSentences}}`
  placeholders; seeded from built-in defaults on load and never overwritten.
- Generator model: dynamic (current session model) or static, chosen from a
  type-to-search picker that defaults to the session's `enabledModels` scope
  (Tab switches to all available models). `/suggest-model <query>` accepts an
  exact `provider/id`, `dynamic`, or a fuzzy search.
- Configurable suggestion count (`/suggest-max`, 1–10, default 3) and
  per-suggestion sentence cap (`/suggest-sentences`, 1–30, default 5).
- Thinking level control for generation (`/suggest-thinking`).
- Per-request `sessionId` / `disableContinuation` so providers that route by
  session (e.g. OpenCode's `x-opencode-session`) work and prompt caches stay
  keyed to the session; `toolChoice: "none"` in full mode keeps the model from
  acting on the suggestion instruction.
- Provider error text surfaced in the notification, and parsing that accepts
  both a bare JSON array and an object wrapping one (`{"suggestions": [...]}`).
