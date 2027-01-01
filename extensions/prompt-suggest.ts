/**
 * prompt-suggest — auto-complete for the user's next prompt.
 *
 * On `agent_settled` (agent fully idle), asks a model to draft N possible
 * next user replies (N = maxSuggestions, default 3; 1–maxSentences sentences
 * each, default 5) based on the conversation, then shows them in a
 * questionnaire-style picker (same look as
 * rpiv-ask-user-question / the built-in question example):
 *
 *   Enter                 send the selected suggestion immediately
 *   Ctrl+Enter           fill the editor with it for editing
 *   "Type something."     focusing the row turns it into an inline input;
 *                        typing writes into the row, Enter sends,
 *                        Shift+Enter inserts a newline, Esc dismisses
 *   Esc                   dismiss
 *
 * Context (what the generator sees):
 *   full     (default) the session's whole loaded context, verbatim — system
 *            prompt, tool declarations and messages — with one trailing
 *            instruction appended. Reuses the session id and prompt prefix so
 *            providers serve the conversation from the prompt cache instead
 *            of re-reading it (with the dynamic generator model; a static
 *            model is a different model and simply gets the whole context).
 *   window   the last N counted items of the conversation (default 6),
 *            rebuilt as a small standalone prompt. `windowDetail` sets what
 *            counts: "messages" (user text + final assistant replies,
 *            default), "tools" (+ tool calls and tool results) or
 *            "thinking" (+ the model's thinking blocks).
 *
 * Generator model: dynamic (the currently running model) or static (a fixed
 * model you pick). Settings persist in `<agent dir>/prompt-suggest.json`
 * (the agent dir is `getAgentDir()` — `~/.pi/agent` by default).
 *
 * Prompts (editable, read fresh on every generation — edits apply immediately),
 * in `<agent dir>/prompt-suggest/`:
 *   prompt-window.md   system prompt for window mode
 *   prompt-full.md     trailing instruction for full mode
 *   prompt-custom.md   appended to whichever prompt is used
 *   {{maxSuggestions}} and {{maxSentences}} in any of them are replaced from
 *   settings. A missing or empty prompt-window/prompt-full falls back to the
 *   built-in default; the files are seeded on load and never overwritten.
 *
 * Commands:
 *   /suggest-toggle        on/off auto-suggest after each turn
 *   /suggest-model         pick dynamic or a static model (type-to-search picker;
 *                          defaults to the session's enabledModels scope, Tab
 *                          switches to all available models)
 *   /suggest-model <query> exact provider/id, "dynamic", or a search query:
 *                          one match sets it, several open the picker pre-filtered
 *                          (e.g. /suggest-model opencode-go/deepseek-v4.1-flash)
 *   /suggest-thinking      show thinking level, or set it:
 *                          off, minimal, low (default), medium, high, xhigh, max
 *   /suggest-context       show context mode, or set it:
 *                          full | window [n] (e.g. /suggest-context window 8)
 *   /suggest-detail        show window detail, or set it:
 *                          messages | tools | thinking
 *   /suggest-max           show how many suggestions to generate, or set it:
 *                          1-10 (default 3)
 *   /suggest-sentences     show the per-suggestion sentence cap, or set it:
 *                          1-30 (default 5)
 *   /suggest-now           show suggestions for the current conversation
 *
 * Pressing Esc during generation cancels it (a "Generating…" overlay is shown
 * while the model runs).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { convertToLlm, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Context, Message } from "@earendil-works/pi-ai";
import {
	CURSOR_MARKER,
	Editor,
	Input,
	Key,
	fuzzyFilter,
	matchesKey,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { EditorTheme } from "@earendil-works/pi-tui";

const AGENT_DIR = getAgentDir();
const SETTINGS_PATH = path.join(AGENT_DIR, "prompt-suggest.json");
const PROMPTS_DIR = path.join(AGENT_DIR, "prompt-suggest");
const PROMPT_WINDOW_PATH = path.join(PROMPTS_DIR, "prompt-window.md");
const PROMPT_FULL_PATH = path.join(PROMPTS_DIR, "prompt-full.md");
const PROMPT_CUSTOM_PATH = path.join(PROMPTS_DIR, "prompt-custom.md");
const DEFAULT_MAX_SUGGESTIONS = 3;
const MAX_SUGGESTIONS_LIMIT = 10;
const DEFAULT_MAX_SENTENCES = 5;
const MAX_SENTENCES_LIMIT = 30;
const GENERATION_TIMEOUT_MS = 120_000;
const ASSISTANT_TRUNCATE = 2000;
const USER_TRUNCATE = 1000;
const TOOL_ARGS_TRUNCATE = 400;
const DEFAULT_WINDOW_SIZE = 6;

type ThinkingSetting = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const THINKING_LEVELS: ThinkingSetting[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

type ContextMode = "full" | "window";
type WindowDetail = "messages" | "tools" | "thinking";
const WINDOW_DETAILS: WindowDetail[] = ["messages", "tools", "thinking"];

type Settings = {
	enabled: boolean;
	mode: "dynamic" | "static";
	staticModel?: string;
	thinking: ThinkingSetting;
	/** "full" = whole loaded session context (cache friendly); "window" = last N items. */
	context: ContextMode;
	/** How many items the window keeps (in full mode: unused). */
	windowSize: number;
	/** What counts/included in window mode: messages only, +tool calls, +thinking. */
	windowDetail: WindowDetail;
	/** How many suggestions to ask for and keep (default 3, range 1-10). */
	maxSuggestions: number;
	/** Per-suggestion sentence cap (default 5, range 1-30). */
	maxSentences: number;
};

function loadSettings(): Settings {
	try {
		const parsed = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8")) as Partial<Settings>;
		const thinking = THINKING_LEVELS.includes(parsed.thinking as ThinkingSetting)
			? (parsed.thinking as ThinkingSetting)
			: "low";
		const windowSize =
			typeof parsed.windowSize === "number" && Number.isFinite(parsed.windowSize) && parsed.windowSize >= 1
				? Math.floor(parsed.windowSize)
				: DEFAULT_WINDOW_SIZE;
		const maxSuggestions =
			typeof parsed.maxSuggestions === "number" &&
			Number.isInteger(parsed.maxSuggestions) &&
			parsed.maxSuggestions >= 1 &&
			parsed.maxSuggestions <= MAX_SUGGESTIONS_LIMIT
				? parsed.maxSuggestions
				: DEFAULT_MAX_SUGGESTIONS;
		const maxSentences =
			typeof parsed.maxSentences === "number" &&
			Number.isInteger(parsed.maxSentences) &&
			parsed.maxSentences >= 1 &&
			parsed.maxSentences <= MAX_SENTENCES_LIMIT
				? parsed.maxSentences
				: DEFAULT_MAX_SENTENCES;
		return {
			enabled: parsed.enabled !== false,
			mode: parsed.mode === "static" ? "static" : "dynamic",
			staticModel: typeof parsed.staticModel === "string" ? parsed.staticModel : undefined,
			thinking,
			context: parsed.context === "window" ? "window" : "full",
			windowSize,
			windowDetail: WINDOW_DETAILS.includes(parsed.windowDetail as WindowDetail)
				? (parsed.windowDetail as WindowDetail)
				: "messages",
			maxSuggestions,
			maxSentences,
		};
	} catch {
		return {
			enabled: true,
			mode: "dynamic",
			thinking: "low",
			context: "full",
			windowSize: DEFAULT_WINDOW_SIZE,
			windowDetail: "messages",
			maxSuggestions: DEFAULT_MAX_SUGGESTIONS,
			maxSentences: DEFAULT_MAX_SENTENCES,
		};
	}
}

function saveSettings(s: Settings): void {
	try {
		fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
		fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, "\t") + "\n");
	} catch {
		/* settings are best-effort; in-memory state still applies */
	}
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "text"; text: string } => typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text")
		.map((c) => c.text)
		.join("\n")
		.trim();
}

function contentThinking(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((c): c is { type: "thinking"; thinking: string } =>
			typeof c === "object" && c !== null && (c as { type?: unknown }).type === "thinking",
		)
		.map((c) => c.thinking)
		.join("\n")
		.trim();
}

function contentToolCalls(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	return content
		.filter((c): c is { type: "toolCall"; name: string; arguments?: unknown } =>
			typeof c === "object" && c !== null && (c as { type?: unknown }).type === "toolCall",
		)
		.map((c) => {
			let args: string;
			try {
				args = JSON.stringify(c.arguments ?? {});
			} catch {
				args = String(c.arguments);
			}
			return `${c.name}(${truncate(args, TOOL_ARGS_TRUNCATE)})`;
		});
}

function truncate(text: string, max: number): string {
	return text.length > max ? text.slice(0, max) + " …" : text;
}

/**
 * Build the conversation excerpt for "window" context mode: the last `limit`
 * counted items, oldest first.
 *
 * detail = "messages": user text + final assistant replies. An assistant
 *   message that calls tools is mid-round (the model "doing its whole thing"),
 *   so it is neither included nor counted — one user↔assistant exchange counts
 *   as 2 items.
 * detail = "tools": also includes assistant tool calls and tool-result
 *   messages; each counts as an item.
 * detail = "thinking": like "tools", plus the assistant's thinking blocks.
 */
function buildWindow(messages: Message[], limit: number, detail: WindowDetail): string[] {
	const lines: string[] = [];
	let counted = 0;
	for (let i = messages.length - 1; i >= 0 && counted < limit; i--) {
		const message = messages[i];
		if (message.role === "user") {
			const text = contentText(message.content);
			if (!text) continue;
			lines.unshift(`User: ${truncate(text, USER_TRUNCATE)}`);
			counted++;
			continue;
		}
		if (message.role === "toolResult") {
			if (detail === "messages") continue;
			const text = contentText(message.content) || "(no output)";
			lines.unshift(`Tool result (${message.toolName}): ${truncate(text, ASSISTANT_TRUNCATE)}`);
			counted++;
			continue;
		}
		if (message.role !== "assistant") continue; // system messages etc. are not part of the excerpt
		const text = contentText(message.content);
		const calls = contentToolCalls(message.content);
		if (detail === "messages") {
			if (calls.length > 0 || !text) continue;
			lines.unshift(`Assistant: ${truncate(text, ASSISTANT_TRUNCATE)}`);
			counted++;
			continue;
		}
		const parts: string[] = [];
		if (detail === "thinking") {
			const thinking = contentThinking(message.content);
			if (thinking) parts.push(`(thinking) ${truncate(thinking, ASSISTANT_TRUNCATE)}`);
		}
		if (text) parts.push(text);
		if (calls.length > 0) parts.push(`[tool calls] ${calls.join("; ")}`);
		if (parts.length === 0) continue;
		lines.unshift(`Assistant: ${truncate(parts.join("\n"), ASSISTANT_TRUNCATE)}`);
		counted++;
	}
	return lines;
}

function splitSentences(text: string): string[] {
	const matches: string[] = text.match(/[^.!?]+[.!?]+/g) ?? [];
	const remainder = text.slice(matches.reduce((n, m) => n + m.length, 0)).trim();
	if (remainder) matches.push(remainder);
	return matches.map((s) => s.trim()).filter(Boolean);
}

function enforceSentenceCap(text: string, maxSentences: number): string | null {
	const sentences = splitSentences(text);
	if (sentences.length === 0) return null;
	if (sentences.length > maxSentences) return sentences.slice(0, maxSentences).join(" ");
	return text.trim();
}

function parseSuggestions(raw: string, max: number, maxSentences: number): string[] {
	let candidates: string[] = [];
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
	const jsonText = fenced ? fenced[1] : raw;
	let parsedStructured = false;
	try {
		const parsed: unknown = JSON.parse(jsonText);
		if (Array.isArray(parsed)) {
			candidates = parsed.filter((v): v is string => typeof v === "string");
			parsedStructured = true;
		} else if (parsed && typeof parsed === "object") {
			// Models sometimes wrap the array in an object, e.g. {"suggestions": [...]}.
			const list = Object.values(parsed as Record<string, unknown>).find((v): v is unknown[] => Array.isArray(v));
			if (list) {
				candidates = list.filter((v): v is string => typeof v === "string");
				parsedStructured = true;
			}
		}
	} catch {
		/* not JSON — use the line-based fallback below */
	}
	if (!parsedStructured) {
		// Fallback: one suggestion per non-empty line, minus numbering.
		candidates = raw
			.split("\n")
			.map((l) => l.replace(/^\s*\d+[.)]\s*/, "").trim())
			.filter((l) => l.startsWith('"') || l.length > 0)
			.map((l) => l.replace(/^"|"$/g, ""))
			.filter(Boolean);
	}

	const seen = new Set<string>();
	const out: string[] = [];
	for (const c of candidates) {
		const cleaned = enforceSentenceCap(c.trim(), maxSentences);
		if (!cleaned) continue;
		const key = cleaned.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(cleaned);
		if (out.length >= max) break;
	}
	return out;
}

// Prompt files live in ~/.pi/agent/prompt-suggest/ and are read fresh on every
// generation, so edits apply without reloading. {{maxSuggestions}} and
// {{maxSentences}} are rendered from settings and prompt-custom.md is appended
// to whichever prompt is used.
const DEFAULT_PROMPT_WINDOW = [
	"You draft possible next messages a user might send to an AI coding assistant.",
	"Reply with ONLY a JSON array of exactly {{maxSuggestions}} distinct strings, nothing else.",
	"Each string is a plausible next user message, written in the user's voice (first person).",
	"Each string is 1 to {{maxSentences}} sentences long, plain text, no markdown, no numbering, no explanation.",
	"Make the suggestions meaningfully different from each other — different angles, follow-ups, or requests.",
].join(" ");

// "full" context mode appends this as a trailing user message to the session's
// own transcript instead of replacing the system prompt — keeping the prompt
// prefix identical to the session's last request so the provider serves the
// conversation from its prompt cache.
const DEFAULT_PROMPT_FULL =
	"[prompt-suggest] This message is a side request, not the user's turn: do not act on it and do not call tools. " +
	"Based on the conversation above, draft the user's {{maxSuggestions}} most likely next messages. " +
	"Reply with ONLY a JSON array of exactly {{maxSuggestions}} distinct strings, nothing else. " +
	"Each string is a plausible next user message written in the user's voice (first person), " +
	"1 to {{maxSentences}} sentences long, plain text, no markdown, no numbering, no explanation. " +
	"Make the suggestions meaningfully different from each other — different angles, follow-ups, or requests.";

/** Create the prompt folder and seed missing files; existing files are never overwritten. */
function ensurePromptFiles(): void {
	try {
		fs.mkdirSync(PROMPTS_DIR, { recursive: true });
		for (const [file, content] of [
			[PROMPT_WINDOW_PATH, DEFAULT_PROMPT_WINDOW],
			[PROMPT_FULL_PATH, DEFAULT_PROMPT_FULL],
		] as const) {
			if (!fs.existsSync(file)) fs.writeFileSync(file, content + "\n");
		}
		if (!fs.existsSync(PROMPT_CUSTOM_PATH)) fs.writeFileSync(PROMPT_CUSTOM_PATH, "");
	} catch {
		/* the prompt folder is optional; built-in defaults still apply */
	}
}

function readPromptFile(file: string, fallback: string): string {
	try {
		const text = fs.readFileSync(file, "utf8").trim();
		return text || fallback;
	} catch {
		return fallback;
	}
}

/** Read prompt-<name>.md + the appended prompt-custom.md, rendering {{maxSuggestions}}. */
function buildPrompt(name: "window" | "full", settings: Settings): string {
	const file = name === "window" ? PROMPT_WINDOW_PATH : PROMPT_FULL_PATH;
	const fallback = name === "window" ? DEFAULT_PROMPT_WINDOW : DEFAULT_PROMPT_FULL;
	const render = (template: string) =>
		template
			.replaceAll("{{maxSuggestions}}", String(settings.maxSuggestions))
			.replaceAll("{{maxSentences}}", String(settings.maxSentences));
	const base = render(readPromptFile(file, fallback));
	const custom = render(readPromptFile(PROMPT_CUSTOM_PATH, ""));
	return custom ? `${base}\n\n${custom}` : base;
}

type ModelItem = {
	/** The value applied as the generator: "dynamic" or "provider/id". */
	value: string;
	label: string;
	detail: string;
	/** Text fuzzy-searched: provider, provider/id, id and model name. */
	searchText: string;
};

type ModelScope = "scoped" | "all";
type ModelLists = {
	/** Session-scoped models from `enabledModels` / `--models` (equals `all` when unscoped). */
	scoped: ModelItem[];
	/** Every available model from a credentialed provider. */
	all: ModelItem[];
	hasScope: boolean;
};

function buildModelItems(models: readonly { provider: string; id: string; name?: string }[]): ModelItem[] {
	const items: ModelItem[] = [
		{ value: "dynamic", label: "dynamic — current model", detail: "", searchText: "dynamic current model" },
	];
	for (const model of models) {
		const value = `${model.provider}/${model.id}`;
		items.push({
			value,
			label: value,
			detail: model.name && model.name !== model.id ? model.name : "",
			searchText: `${model.provider} ${value} ${model.id} ${model.name ?? ""}`,
		});
	}
	return items;
}

function buildModelLists(ctx: ExtensionContext): ModelLists {
	const all = buildModelItems(ctx.modelRegistry.getAvailable());
	const hasScope = ctx.scopedModels.length > 0;
	const scoped = hasScope ? buildModelItems(ctx.scopedModels.map((entry) => entry.model)) : all;
	return { scoped, all, hasScope };
}

function filterModelItems(items: ModelItem[], query: string): ModelItem[] {
	const trimmed = query.trim();
	if (!trimmed) return items;
	return fuzzyFilter(items, trimmed, (item) => item.searchText);
}

function scopeItems(lists: ModelLists, scope: ModelScope): ModelItem[] {
	return scope === "scoped" ? lists.scoped : lists.all;
}

/**
 * Pick a generator model. In the TUI this is a type-to-search list (fuzzy match
 * on provider, provider/id, id and name) over the session's scoped models
 * (`enabledModels` / `--models`) by default; Tab toggles to every available
 * model. Other UI modes fall back to the plain selector. Returns the chosen
 * item's value ("dynamic" or "provider/id") or null when dismissed.
 */
async function pickModel(
	ctx: ExtensionContext,
	lists: ModelLists,
	initialQuery: string,
	initialScope: ModelScope,
): Promise<string | null> {
	if (ctx.mode !== "tui") {
		const filtered = filterModelItems(scopeItems(lists, initialScope), initialQuery);
		if (filtered.length === 0) {
			ctx.ui.notify(`No models match "${initialQuery}"`, "error");
			return null;
		}
		const labels = filtered.map((item) => item.label);
		const choice = await ctx.ui.select("Generator model", labels);
		if (!choice) return null;
		const index = labels.indexOf(choice);
		return index >= 0 ? filtered[index].value : null;
	}

	return ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		const MAX_VISIBLE = 10;
		const input = new Input({ prompt: "Search: ", placeholder: "type to filter models" });
		input.focused = true;
		if (initialQuery) input.setValue(initialQuery);
		let scope: ModelScope = initialScope;
		let filtered = filterModelItems(scopeItems(lists, scope), input.getValue());
		let selected = 0;
		let cachedLines: string[] | undefined;

		function refresh() {
			cachedLines = undefined;
			tui.requestRender();
		}

		function render(width: number): string[] {
			if (cachedLines) return cachedLines;
			const renderWidth = Math.max(1, width);
			const lines: string[] = [];
			lines.push(theme.fg("accent", "─".repeat(renderWidth)));
			lines.push(" " + theme.bold("Generator model"));
			if (lists.hasScope) {
				const scopeText =
					scope === "scoped"
						? `Scope: session models (${lists.scoped.length - 1}) · Tab: all models`
						: `Scope: all models (${lists.all.length - 1}) · Tab: session models`;
				lines.push(" " + theme.fg("muted", scopeText));
			}
			for (const line of input.render(Math.max(1, renderWidth - 1))) {
				lines.push(" " + line);
			}
			lines.push("");
			if (filtered.length === 0) {
				lines.push(" " + theme.fg("warning", "No matching models"));
			} else {
				const startIndex = Math.max(
					0,
					Math.min(selected - Math.floor(MAX_VISIBLE / 2), filtered.length - MAX_VISIBLE),
				);
				const endIndex = Math.min(startIndex + MAX_VISIBLE, filtered.length);
				for (let i = startIndex; i < endIndex; i++) {
					const item = filtered[i];
					const isActive = i === selected;
					const pointer = isActive ? "❯ " : "  ";
					const label = isActive ? theme.fg("accent", item.label) : item.label;
					const detail = item.detail ? " " + theme.fg("muted", `(${item.detail})`) : "";
					lines.push(` ${pointer}${label}${detail}`);
				}
				if (startIndex > 0 || endIndex < filtered.length) {
					lines.push(" " + theme.fg("dim", `(${selected + 1}/${filtered.length})`));
				}
			}
			lines.push("");
			lines.push(
				" " +
					theme.fg(
						"dim",
						"Type to search · Enter to select · ↑/↓ to navigate · Esc to cancel" +
							(lists.hasScope ? " · Tab: switch scope" : ""),
					),
			);
			lines.push(theme.fg("accent", "─".repeat(renderWidth)));
			cachedLines = lines;
			return lines;
		}

		function handleInput(data: string) {
			if (matchesKey(data, Key.escape) || matchesKey(data, "ctrl+c")) {
				done(null);
				return;
			}
			if (matchesKey(data, Key.tab)) {
				if (lists.hasScope) {
					scope = scope === "scoped" ? "all" : "scoped";
					filtered = filterModelItems(scopeItems(lists, scope), input.getValue());
					selected = 0;
					refresh();
				}
				return;
			}
			if (matchesKey(data, Key.up)) {
				if (filtered.length > 0) {
					selected = selected === 0 ? filtered.length - 1 : selected - 1;
					refresh();
				}
				return;
			}
			if (matchesKey(data, Key.down)) {
				if (filtered.length > 0) {
					selected = selected === filtered.length - 1 ? 0 : selected + 1;
					refresh();
				}
				return;
			}
			if (matchesKey(data, Key.enter)) {
				const item = filtered[selected];
				if (item) done(item.value);
				return;
			}
			const previous = input.getValue();
			input.handleInput(data);
			if (input.getValue() !== previous) {
				filtered = filterModelItems(scopeItems(lists, scope), input.getValue());
				selected = 0;
			}
			refresh();
		}

		return {
			render,
			invalidate: () => {
				cachedLines = undefined;
			},
			handleInput,
		};
	});
}

export default function (pi: ExtensionAPI) {
	let settings = loadSettings();
	let busy = false;
	ensurePromptFiles();

	function resolveModel(ctx: ExtensionContext) {
		if (settings.mode === "dynamic") return ctx.model;
		if (!settings.staticModel) return null;
		const [provider, ...rest] = settings.staticModel.split("/");
		const modelId = rest.join("/");
		if (!provider || !modelId) return null;
		return ctx.modelRegistry.find(provider, modelId) ?? null;
	}

	type GenResult = { suggestions: string[] } | { error: string } | { cancelled: true };

	async function generateSuggestions(
		ctx: ExtensionContext,
		controller: AbortController,
		userCancelled: () => boolean,
	): Promise<GenResult> {
		// The session's active projection is the conversation the model has loaded:
		// compaction summaries stand in for dropped turns, and context edits
		// (recovery omissions, rewrites) are already applied.
		const messages = convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
		const hasAssistant = messages.some((message) => message.role === "assistant");

		let requestContext: Context;
		if (settings.context === "full") {
			if (!hasAssistant) return { error: "No recent assistant reply to base suggestions on" };
			requestContext = {
				messages: [
					...messages,
					{
						role: "user",
						content: [{ type: "text", text: buildPrompt("full", settings) }],
						timestamp: Date.now(),
					},
				],
			};
		} else {
			const lines = buildWindow(messages, settings.windowSize, settings.windowDetail);
			if (lines.length === 0) return { error: "No recent assistant reply to base suggestions on" };
			const conversation = lines.join("\n\n");
			requestContext = {
				systemPrompt: buildPrompt("window", settings),
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `Conversation so far:\n\n${conversation}\n\nWrite ${settings.maxSuggestions} possible next user replies.`,
							},
						],
						timestamp: Date.now(),
					},
				],
			};
		}

		const model = resolveModel(ctx);
		if (!model) {
			return {
				error:
					settings.mode === "static"
						? `Static model "${settings.staticModel ?? ""}" not found — pick one with /suggest-model`
						: "No model available",
			};
		}
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
			return { error: `No authentication configured for ${model.provider}/${model.id}` };
		}

		try {
			// Use streamSimple (not complete) so `reasoning` is honored. The level comes
			// from settings (default "low"); "off" omits `reasoning` entirely so the
			// provider disables thinking. Suggestions are short and structural, so high
			// thinking only adds latency — but the user can raise it if needed.
			const reasoning = settings.thinking === "off" ? undefined : settings.thinking;
			const response = await ctx.modelRegistry
				.streamSimple(model, requestContext, {
					signal: controller.signal,
					reasoning,
					// Session identity in both modes: some providers route by it (OpenCode
					// requires the x-opencode-session header) and prompt caches/affinity key
					// on it (OpenAI prompt_cache_key, Anthropic cache session, Mistral
					// promptCacheKey). disableContinuation keeps this side request from
					// overwriting provider thread state; toolChoice "none" (full mode only,
					// where the session's tools are declared) keeps the model from acting.
					sessionId: ctx.sessionManager.getSessionId(),
					disableContinuation: true,
					...(settings.context === "full" ? { toolChoice: "none" as const } : {}),
				})
				.result();
			if (response.stopReason === "aborted")
				return userCancelled()
					? { cancelled: true }
					: { error: `Generation timed out after ${GENERATION_TIMEOUT_MS / 1000}s — the model may be slow; try again` };
			if (response.stopReason === "error")
				return {
					error: `Generation failed (model error)${response.errorMessage ? `: ${response.errorMessage}` : ""}`,
				};
			const text = response.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			const suggestions = parseSuggestions(text, settings.maxSuggestions, settings.maxSentences);
			return suggestions.length > 0 ? { suggestions } : { error: "Model didn't return parseable suggestions" };
		} catch (err) {
			if (userCancelled()) return { cancelled: true };
			if (controller.signal.aborted)
				return { error: `Generation timed out after ${GENERATION_TIMEOUT_MS / 1000}s — the model may be slow; try again` };
			return { error: `Generation failed: ${err instanceof Error ? err.message : String(err)}` };
		}
	}

	// ── Generation overlay (Esc cancels) ──────────────────────────────────
	// Esc is a reserved keybinding, so a shortcut won't work — instead show a
	// lightweight ui.custom overlay while the model runs and handle Esc here.
	// `onCancel` aborts generation; `close()` dismisses the overlay once the
	// generation settles (success, error, or cancel).
	function startGeneratingOverlay(
		ctx: ExtensionContext,
		onCancel: () => void,
	): { close: () => void } | null {
		if (!ctx.hasUI || ctx.mode !== "tui") return null;
		let closed = false;
		let doneFn: ((cancelled: boolean) => void) | null = null;
		// Single dismiss path: `closed` guards exactly once, and the host
		// `done` is called through `doneFn` (which has no guard of its own).
		// The old code set `closed` in `close()` and again inside `doneFn`,
		// so the guard swallowed the dismissal and the overlay stayed in the
		// dialog stack after generation settled.
		const dismiss = (cancelled: boolean) => {
			if (closed) return;
			closed = true;
			doneFn?.(cancelled);
		};
		const close = () => dismiss(false);
		ctx.ui.custom<boolean>((_tui, theme, _kb, done) => {
			if (closed) {
				// `close()` ran before the factory assigned `doneFn`; dismiss now.
				done(false);
				return {
					render: () => [],
					invalidate: () => {},
					handleInput: () => {},
				};
			}
			// No guard here: `dismiss` owns the `closed` flag and calls this
			// exactly once, after setting it.
			doneFn = (cancelled: boolean) => {
				done(cancelled);
			};
			return {
				render: (width: number): string[] => {
					const w = Math.max(1, width);
					return [
						theme.fg("accent", "─".repeat(w)),
						` ${theme.fg("accent", "Generating suggestions…")}  ${theme.fg("dim", "Esc to cancel")}`,
						theme.fg("accent", "─".repeat(w)),
					];
				},
				invalidate: () => {},
				handleInput: (data: string) => {
					if (matchesKey(data, Key.escape) || data === "\x03") {
						onCancel();
						dismiss(true);
					}
				},
			};
		});
		return { close };
	}

	// ── Picker UI (mirrors question.ts / rpiv-ask-user-question) ──────────
	type Pick =
		| { kind: "send"; text: string }
		| { kind: "edit"; text: string }
		| { kind: "custom"; text: string }
		| null;

	async function showPicker(ctx: ExtensionContext, suggestions: string[]): Promise<Pick> {
		if (!ctx.hasUI || ctx.mode !== "tui") return null;
		const otherIndex = suggestions.length;

		return ctx.ui.custom<Pick | null>((tui, theme, _kb, done) => {
			let selected = 0;
			// rpiv-style: focusing the "Type something." row turns that row itself
			// into an inline input — typing writes directly into the row, no
			// separate editor view. `editing` is the input-mode flag.
			let editing = false;
			let cachedLines: string[] | undefined;
			const editorTheme: EditorTheme = {
				borderColor: (s) => theme.fg("accent", s),
				selectList: {
					selectedPrefix: (t) => theme.fg("accent", t),
					selectedText: (t) => theme.fg("accent", t),
					description: (t) => theme.fg("muted", t),
					scrollInfo: (t) => theme.fg("dim", t),
					noMatch: (t) => theme.fg("warning", t),
				},
			};
			const editor = new Editor(tui, editorTheme);
			const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
			// rpiv `routeInputMode`: confirm builds a custom answer from the buffer;
			// an empty buffer yields no answer, so Enter is ignored and the input
			// stays active. Non-empty Enter confirms immediately.
			editor.onSubmit = (value) => {
				const v = value.trim();
				if (v) done({ kind: "custom", text: v });
			};
			editor.onChange = () => {
				refresh();
			};

			function refresh() {
				cachedLines = undefined;
				tui.requestRender();
			}

			function render(width: number): string[] {
				if (cachedLines) return cachedLines;

				const lines: string[] = [];
				const renderWidth = Math.max(1, width);
				// rpiv `WrappingSelect` numbering: pad numbers to the width of the
				// largest row number (suggestions + the "Type something." row).
				const numberWidth = String(otherIndex + 1).length;

				function buildRowPrefix(index: number, isActive: boolean): string {
					const pointer = isActive ? "❯ " : "  ";
					return `${pointer}${String(index + 1).padStart(numberWidth, " ")}. `;
				}

				// rpiv `renderItem`: label block (selected → whole line accent),
				// then a muted description block on continuation-prefixed lines.
				function renderRow(label: string, description: string | undefined, index: number, isActive: boolean) {
					const rowPrefix = buildRowPrefix(index, isActive);
					const continuationPrefix = " ".repeat(visibleWidth(rowPrefix));
					const contentWidth = Math.max(1, renderWidth - visibleWidth(rowPrefix));
					for (const [li, segment] of wrapTextWithAnsi(label, contentWidth).entries()) {
						const line = `${li === 0 ? rowPrefix : continuationPrefix}${segment}`;
						lines.push(isActive ? theme.fg("accent", line) : line);
					}
					if (description) {
						for (const segment of wrapTextWithAnsi(description, contentWidth)) {
							lines.push(`${continuationPrefix}${theme.fg("muted", segment)}`);
						}
					}
				}

				// rpiv heading: header chip (`bg("selectedBg", " … ")`), Spacer,
				// bold question, Spacer — no extra info line. The top/bottom borders
				// wrap the whole picker.
				lines.push(theme.fg("accent", "─".repeat(renderWidth)));
				lines.push(" " + theme.bg("selectedBg", " Next reply "));
				lines.push("");
				lines.push(" " + theme.bold("Which suggestion should I send next?"));
				lines.push("");

				for (const [i, s] of suggestions.entries()) {
					// First sentence is the label; the remaining sentences render as
					// the muted description block, exactly like rpiv options.
					const [first, ...rest] = splitSentences(s);
					renderRow(first ?? s, rest.length ? rest.join(" ") : undefined, i, i === selected);
				}
				// The "Type something." row: while editing, the row itself is the
				// input. Render the buffer (not `editor.render()` — that returns a
				// bordered box, whose top/bottom `─` lines and extra line push the
				// cursor off the row). Mirrors rpiv `renderInlineInputRow`: the
				// cursor cell is reverse-video on the `❯ N. ` row itself, with
				// continuation-prefixed lines only when the buffer wraps/newlines.
				if (editing) {
					const rowPrefix = buildRowPrefix(otherIndex, true);
					const continuationPrefix = " ".repeat(visibleWidth(rowPrefix));
					const contentWidth = Math.max(1, renderWidth - visibleWidth(rowPrefix));
					const buffer = editor.getText();
					const cursorOffset = (() => {
						const lines = editor.getLines();
						const cursor = editor.getCursor();
						let offset = cursor.col;
						for (let i = 0; i < cursor.line; i++) offset += (lines[i]?.length ?? 0) + 1;
					return offset;
				})();
				const resolved = cursorOffset >= 0 && cursorOffset <= buffer.length ? cursorOffset : buffer.length;
				const before = buffer.slice(0, resolved);
				const [firstGrapheme] = graphemeSegmenter.segment(buffer.slice(resolved));
				const rawAt = firstGrapheme ? firstGrapheme.segment : "";
				const cursorAtLineEnd = rawAt === "\n";
				const atCursor = rawAt === "" || rawAt === " " || cursorAtLineEnd ? "\xa0" : rawAt;
				const after = buffer.slice(resolved + (cursorAtLineEnd ? 0 : rawAt.length));
				const raw = `${before}${CURSOR_MARKER}\x1b[7m${atCursor}\x1b[27m${after}`;
				for (const [li, segment] of wrapTextWithAnsi(raw, contentWidth).entries()) {
					lines.push(theme.fg("accent", `${li === 0 ? rowPrefix : continuationPrefix}${segment}`));
				}
				} else {
					renderRow("Type something.", undefined, otherIndex, selected === otherIndex);
				}

				// rpiv footer: Spacer, then one dim hint line joined with " · ".
				// Input mode appends the Shift+Enter newline hint (Ctrl+U is rpiv's
				// custom buffer only — this picker's Editor has no Ctrl+U clear).
				lines.push("");
				lines.push(
					" " +
							theme.fg(
							"dim",
								editing
										? "Enter to send · ↑/↓ to navigate · Esc to cancel · Shift+Enter for newline"
									: "Enter to send · ↑/↓ to navigate · Esc to cancel",
							),
				);

				// Bottom border — wraps the whole picker with the top border.
				lines.push(theme.fg("accent", "─".repeat(renderWidth)));

				cachedLines = lines;
				return lines;
			}

			// Move the cursor; landing on the "Type something." row activates the
			// inline input (rpiv `activatesInputMode`), leaving it deactivates it.
			function moveSelection(delta: number) {
				selected = (selected + delta + otherIndex + 1) % (otherIndex + 1);
				editing = selected === otherIndex;
				refresh();
			}

			function handleInput(data: string) {
				if (editing) {
					// Inline input on the fourth row, exactly like rpiv `routeInputMode`:
					// Esc cancels the whole picker; ↑↓ move the cursor inside the
					// buffer only when possible, otherwise they navigate away;
				// every other keystroke (typing, backspace, Shift+Enter…)
				// forwards to the Editor.
					if (matchesKey(data, Key.escape) || matchesKey(data, "ctrl+c")) {
						done(null);
						return;
					}
					if (matchesKey(data, Key.up)) {
						if (editor.getCursor().line > 0) {
							editor.handleInput(data);
							refresh();
						} else {
							moveSelection(-1);
						}
						return;
					}
					if (matchesKey(data, Key.down)) {
						if (editor.getCursor().line < editor.getLines().length - 1) {
							editor.handleInput(data);
							refresh();
						} else {
							moveSelection(1);
						}
						return;
					}
					editor.handleInput(data);
					refresh();
					return;
				}

				// Arrows only — rpiv binds navigation to `tui.select.up`/`down` and
				// ignores every other keystroke outside the input row, so j/k are
				// plain characters again (and type normally in the input row).
				if (matchesKey(data, Key.up)) {
					moveSelection(-1);
					return;
				}
				if (matchesKey(data, Key.down)) {
					moveSelection(1);
					return;
				}

				// Shift+Enter is `tui.input.newLine` in rpiv — a newline inside the
				// input row, not an edit shortcut — so it is no longer intercepted
				// here; it only reaches the Editor while editing.
				if (matchesKey(data, "ctrl+enter") || data === "\x1b[13;5u") {
					done({ kind: "edit", text: suggestions[selected] });
					return;
				}
				if (matchesKey(data, Key.enter)) {
					done({ kind: "send", text: suggestions[selected] });
					return;
				}
				if (matchesKey(data, Key.escape) || matchesKey(data, "ctrl+c")) {
				done(null);
				}
			}

			return {
				render,
				invalidate: () => {
					cachedLines = undefined;
				},
				handleInput,
			};
		});
	}

	async function suggestNow(ctx: ExtensionContext) {
		if (busy) return;
		if (ctx.mode !== "tui") {
			ctx.ui.notify("prompt-suggest needs the TUI", "warning");
			return;
		}
		busy = true;
		try {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), GENERATION_TIMEOUT_MS);
			let userCancelled = false;
			const overlay = startGeneratingOverlay(ctx, () => {
				userCancelled = true;
				controller.abort();
			});
			const result = await generateSuggestions(ctx, controller, () => userCancelled);
			clearTimeout(timer);
			overlay?.close();
			if ("cancelled" in result) return; // Esc pressed — nothing to show
			if ("error" in result) {
				ctx.ui.notify(result.error, "warning");
				return;
			}
			const suggestions = result.suggestions;
			const pick = await showPicker(ctx, suggestions);
			if (!pick) return;
			if (pick.kind === "send" || pick.kind === "custom") {
				await pi.sendUserMessage(pick.text);
			} else if (pick.kind === "edit") {
				ctx.ui.setEditorText(pick.text);
			}
		} finally {
			busy = false;
		}
	}

	pi.on("agent_settled", async (event, ctx) => {
		if (!settings.enabled || busy || event.aborted) return;
		if (ctx.mode !== "tui") return;
		if (ctx.ui.getEditorText().trim()) return; // user is already typing
		await suggestNow(ctx);
	});

	pi.registerCommand("suggest-toggle", {
		description: "Toggle auto-suggestions after each turn",
		handler: async (_args, ctx) => {
			settings.enabled = !settings.enabled;
			saveSettings(settings);
			ctx.ui.notify(`prompt-suggest ${settings.enabled ? "enabled" : "disabled"}`, "info");
		},
	});

	pi.registerCommand("suggest-model", {
		description: "Pick generator model: dynamic (current) or a static model (type to search; Tab switches scope)",
		handler: async (args, ctx) => {
			const apply = (choice: string) => {
				if (choice === "dynamic") {
					settings.mode = "dynamic";
					delete settings.staticModel;
					ctx.ui.notify("prompt-suggest generator: dynamic (current model)", "info");
				} else {
					settings.mode = "static";
					settings.staticModel = choice;
					ctx.ui.notify(`prompt-suggest generator: static ${choice}`, "info");
				}
				saveSettings(settings);
			};

			const lists = buildModelLists(ctx);
			const defaultScope: ModelScope = lists.hasScope ? "scoped" : "all";
			const trimmed = args.trim();
			if (trimmed) {
				const lower = trimmed.toLowerCase();
				if (lower === "dynamic") {
					apply("dynamic");
					return;
				}
				// An exact, available provider/id match wins outright.
				const [provider, ...rest] = trimmed.split("/");
				const modelId = rest.join("/");
				if (provider && modelId) {
					const value = `${provider}/${modelId}`;
					if (lists.all.some((item) => item.value === value)) {
						apply(value);
						return;
					}
				}
				// Otherwise search: the session scope first, then all available models.
				let searchScope: ModelScope = defaultScope;
				let matches = filterModelItems(scopeItems(lists, searchScope), trimmed);
				if (matches.length === 0 && lists.hasScope && searchScope === "scoped") {
					searchScope = "all";
					matches = filterModelItems(lists.all, trimmed);
				}
				if (matches.length === 0) {
					ctx.ui.notify(`No models match "${trimmed}"`, "error");
					return;
				}
				if (matches.length === 1) {
					apply(matches[0].value);
					return;
				}
				const choice = await pickModel(ctx, lists, trimmed, searchScope);
				if (choice) apply(choice);
				return;
			}

			const choice = await pickModel(ctx, lists, "", defaultScope);
			if (choice) apply(choice);
		},
	});

	pi.registerCommand("suggest-thinking", {
		description: "Set thinking level for generation: off, minimal, low, medium, high, xhigh, max",
		handler: async (args, ctx) => {
			const trimmed = args.trim().toLowerCase();
			if (!trimmed) {
				ctx.ui.notify(`prompt-suggest thinking: ${settings.thinking} (levels: ${THINKING_LEVELS.join(", ")})`, "info");
				return;
			}
			if (!THINKING_LEVELS.includes(trimmed as ThinkingSetting)) {
				ctx.ui.notify(`Unknown thinking level "${trimmed}" — use one of: ${THINKING_LEVELS.join(", ")}`, "error");
				return;
			}
			settings.thinking = trimmed as ThinkingSetting;
			saveSettings(settings);
			ctx.ui.notify(`prompt-suggest thinking: ${settings.thinking}`, "info");
		},
	});

	pi.registerCommand("suggest-context", {
		description: "Set suggestion context: full (whole loaded context) or window [n] (last n messages)",
		handler: async (args, ctx) => {
			const describe = () =>
				settings.context === "full"
					? "full (whole loaded context, prompt-cache friendly)"
					: `window ${settings.windowSize} (detail: ${settings.windowDetail})`;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length === 0) {
				ctx.ui.notify(`prompt-suggest context: ${describe()}`, "info");
				return;
			}
			const first = parts[0].toLowerCase();
			if (first === "full") {
				settings.context = "full";
				saveSettings(settings);
				ctx.ui.notify(`prompt-suggest context: ${describe()}`, "info");
				return;
			}
			// Accept "window [n]" and a bare number as shorthand for window mode.
			const sizeArg = first === "window" ? parts[1] : first;
			if (first === "window" || sizeArg !== undefined) {
				if (sizeArg !== undefined) {
					const size = Number(sizeArg);
					if (!Number.isInteger(size) || size < 1) {
						ctx.ui.notify("Usage: /suggest-context [full | window [amount]]", "error");
						return;
					}
					settings.windowSize = size;
				}
				settings.context = "window";
				saveSettings(settings);
				ctx.ui.notify(`prompt-suggest context: ${describe()}`, "info");
				return;
			}
			ctx.ui.notify("Usage: /suggest-context [full | window [amount]]", "error");
		},
	});

	pi.registerCommand("suggest-detail", {
		description: "What counts in window mode: messages, tools (+tool calls), thinking (+thinking)",
		handler: async (args, ctx) => {
			const trimmed = args.trim().toLowerCase();
			if (!trimmed) {
				ctx.ui.notify(
					`prompt-suggest window detail: ${settings.windowDetail} (options: ${WINDOW_DETAILS.join(", ")})`,
					"info",
				);
				return;
			}
			if (!WINDOW_DETAILS.includes(trimmed as WindowDetail)) {
				ctx.ui.notify(`Unknown window detail "${trimmed}" — use one of: ${WINDOW_DETAILS.join(", ")}`, "error");
				return;
			}
			settings.windowDetail = trimmed as WindowDetail;
			saveSettings(settings);
			ctx.ui.notify(`prompt-suggest window detail: ${settings.windowDetail}`, "info");
		},
	});

	pi.registerCommand("suggest-max", {
		description: `How many suggestions to generate (1-${MAX_SUGGESTIONS_LIMIT}, default ${DEFAULT_MAX_SUGGESTIONS})`,
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				ctx.ui.notify(
					`prompt-suggest max suggestions: ${settings.maxSuggestions} (range 1-${MAX_SUGGESTIONS_LIMIT})`,
					"info",
				);
				return;
			}
			const value = Number(trimmed);
			if (!Number.isInteger(value) || value < 1 || value > MAX_SUGGESTIONS_LIMIT) {
				ctx.ui.notify(
					`Invalid suggestion count "${trimmed}" — use a whole number from 1 to ${MAX_SUGGESTIONS_LIMIT}`,
					"error",
				);
				return;
			}
			settings.maxSuggestions = value;
			saveSettings(settings);
			ctx.ui.notify(`prompt-suggest max suggestions: ${settings.maxSuggestions}`, "info");
		},
	});

	pi.registerCommand("suggest-sentences", {
		description: `Sentence cap per suggestion (1-${MAX_SENTENCES_LIMIT}, default ${DEFAULT_MAX_SENTENCES})`,
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				ctx.ui.notify(
					`prompt-suggest max sentences: ${settings.maxSentences} (range 1-${MAX_SENTENCES_LIMIT})`,
					"info",
				);
				return;
			}
			const value = Number(trimmed);
			if (!Number.isInteger(value) || value < 1 || value > MAX_SENTENCES_LIMIT) {
				ctx.ui.notify(
					`Invalid sentence cap "${trimmed}" — use a whole number from 1 to ${MAX_SENTENCES_LIMIT}`,
					"error",
				);
				return;
			}
			settings.maxSentences = value;
			saveSettings(settings);
			ctx.ui.notify(`prompt-suggest max sentences: ${settings.maxSentences}`, "info");
		},
	});

	pi.registerCommand("suggest-now", {
		description: "Show next-reply suggestions for the current conversation",
		handler: async (_args, ctx) => suggestNow(ctx),
	});
}
