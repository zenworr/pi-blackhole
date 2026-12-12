# VCC Compaction Pipeline

Blackhole builds a deterministic handoff without a model call. Use it as a guide to the transcript, not as the current state of the world. Follow a `#N` citation with `recall` when the excerpt is incomplete or conflicting.

## What survives a cut

- **Recent user messages:** the founding assignment and recent messages, in order (up to ten excerpts sharing 2,000 characters). Long requests keep both ends. Worker assignments are separated from inherited parent history. Shell output, expanded skills, attachments and notifications are context, not user instructions.
- **Tool results (historical):** up to eight cited results, favoring diagnostics, checks and retries. Parallel calls are matched by identity. A successful Code Mode call can contain failed or unfinished operations. A later successful command does not prove that the user's goal is complete.
- **Files and changes:** observed file operations, not just paths mentioned in arguments. Shell attribution is conservative: unsupported expressions and uncertain working directories can leave gaps. This is neither a complete change log nor a replacement for checking the working tree.
- **Commits:** up to eight Git confirmations with the invoking command's citation. A matching command plus bracketed Git output is evidence of a local commit, even if a subsequent push failed. A proposed message, a hash-like job number, or an exit code alone is not.
- **Earlier preference quotes:** short, explicit standing instructions. Quotes already displayed as recent messages are hidden here, not dropped from saved state. Later corrections can supersede them.

Excerpts are selective. They can include short diagnostics, plain-text status reports and measurements from custom tools, small tables and shared shell output. The filter for common credential patterns is not a security guarantee. Successful file reads are not copied into the handoff; use the transcript for the original content.

### User decisions extraction

Keeps confirmed answers from the recognized question-tool result shapes. The built-in `ask_user_question` path retains structured details and its legacy text fallback; additional best-effort, shape-guarded recognition covers selected third-party result formats. Defined in [[src/extract/user-decisions.ts]].

- **Source**: exact tool names `ask_user_question`, `ask_user`, and `ask`, paired with recognized result shapes. Structured `details` are required for third-party aliases; `ask_user_question` retains the legacy `User answers:` text fallback and a narrow rpiv success-envelope fallback. Cancelled results, errors, skipped items, timeout-selected defaults and control outcomes yield no confirmed decision.
- **Line format**: `User decided: <question> → <selected labels or custom answer>`. Notes are appended verbatim, flattened to one line, as `user note:`; a global note becomes `User note (global): …`. Option descriptions and previews are never emitted. Observer serialization adds the same validated projection and bounded status annotations under the original source entry id; the observer prompt is guidance, not a guarantee of model compliance. oh-my-pi is a separate host, so this result recognizer does not establish runtime compatibility with it.
- **Clips**: question 120 chars, answer 240, note 300.
- **Limit**: Max 8 lines, newest kept.

## How it works

`compileHandoff()` in [[src/core/summarize.ts]] normalizes the current window, separates sources, filters noise and builds sections. It merges the records with the previous handoff before formatting. The brief keeps role labels; worker notifications retain short result excerpts instead of the full transport envelope.

## Brief transcript

The brief transcript is a compressed representation of the full conversation. Built by [[src/core/brief.ts]].

### Token counting

Uses `Intl.Segmenter` for Unicode-aware word segmentation. Stop words excluded from token budget. Falls back to whitespace split when `Intl.Segmenter` is unavailable.

### Compression rules

Rules applied when compressing each message type into the brief transcript.

- **User messages**: Truncated to 256 tokens (excluding stop words)
- **Assistant messages**: Truncated to 200 tokens
- **Bash compression**: Strip `cd <path> &&`, pipe tails (`head/tail/sort/wc`), cap 120 chars
- **Tool one-liners**: Extract path/command/query for summary via [[src/core/tool-args.ts]]
- **Deduplication**: Collapse consecutive identical tool calls as `xN`
- **Error collapse**: Merge back-to-back `[tool_error]` sections with same tool and body
- **Tool call capping**: Keep last 8 tool calls per assistant turn, omit earlier
- **Skills**: keep the name and, for short self-contained skills, a quoted reference under `[context]`.

### Content utilities

Text utilities shared across the pipeline. Defined in [[src/core/content.ts]].

- `clip(text, max)` — Truncate to max chars
- `clipSentence(text, max)` — Find sentence boundary within max chars
- `isContentBearing(args)` — Check tool args for path + content-bearing fields
- `toolCallArgsText(args)` — Extract up to 10KB per content-bearing tool call
- `snippet(text, regex)` — Extract ±60 chars around first match

## Formatting

The brief is bounded to 120 lines and a character budget before wrapping for the TUI. The mutable recall footer is added once. A structured handoff in compaction details keeps new summaries independent of line wrapping and quoted headings. Append mode also renders a fresh segment without copying earlier messages into it.

Old summaries remain readable. Previously inferred goals, preferences and commit claims are unverified and can age out. This does not rewrite any past session entry.

On the first model request after a Blackhole cut, a temporary reminder asks the agent to recover its objective and latest instructions, check completed work and use `recall` if needed. The reminder is not saved as a user message. It stays available across retries until an assistant response succeeds on that branch.

## before-compact hook

The `session_before_compact` hook is the integration point between VCC and OM. Defined in [[src/hooks/before-compact.ts]].

### Guards

The hook checks several conditions before proceeding:

- `compaction: "off"` → Skip auto-triggered compaction (`/blackhole` still works)
- `compactionEngine: "pi-default"` → Let Pi handle auto-compaction
- `compaction: "manual"` → `/compact` falls through to Pi, only `/blackhole` uses VCC

### buildOwnCut

The `buildOwnCut()` function determines which messages to compile:

- Find last compaction entry and its `firstKeptEntryId`
- **Orphan recovery**: When `lastKeptEntryId` no longer exists in branch, resume from after last compaction entry
- **Tail behavior**:
  - `pi-default`: Use Pi's `firstKeptEntryId` (respects `keepRecentTokens`, ~20k tokens)
  - `minimal`: Keep only last user message (aggressive, original pi-vcc behavior)
- **Compact-all**: Single user prompt → compact everything, `firstKeptEntryId=""` sentinel
- **Too few messages**: Cancel if <3 messages (or <2 with pi-default tail)

### Ownership and native fallback

When blackhole is active (`compactionEngine: "blackhole"`), the hook owns the summary for every Pi-initiated compaction — threshold auto-compact, overflow recovery, and manual `/compact` — and returns `{ compaction: { ... } }` to take ownership. In `manual`/`off` modes and for `compactionEngine: "pi-default"` it returns `undefined` so Pi handles the compaction natively (only `/blackhole` forces VCC).

On every yield, Pi's own summarizer runs on the **active session model** — pi captures `this.model` before emitting `session_before_compact` (virtual models re-resolve at request time), so an OM worker model is never used and `sessionFallback` plus OM cooldown policy do not apply to that call. Each yield site emits a `before_compact.yields_to_pi_summarizer` trace with the reason and session-model identity, and blackhole warns once per cooldown window when the session model sits inside one of its own persisted windows.

Defensive delegation: `compile()` returns `""` when everything before the cut is noise-filtered and no previous summary exists. If the VCC summary is empty **and** the OM projection produced no reflections/observations, the hook returns `undefined` (emitting a `before_compact.native_fallback` trace) so Pi's native summarizer writes the summary instead of blackhole replacing the context with a footer-only block. `ExtensionHandler` permits `void`, and Pi only acts on `result?.compaction`, so the bare return is a safe fall-through.

### Cancellation flag

Every `{ cancel: true }` return (own-cut guards, legacy `noAutoCompact`) sets `runtime.lastCompactCancelled = true` so the failure handler can attribute the aborted compaction.

At the start of each attempt, `lastCompactCancelled` resets and `compactWasPiVcc` is overwritten from the `/blackhole` marker. Success consumes the origin marker; failure captures and clears both flags. This attributes hook cancellations correctly without leaking `/blackhole` state into later pi-default attempts — see [[observational-memory#Compaction trigger#Compact-failure handling]].

### OM injection

After VCC `compileHandoff()` produces the structured summary, the hook appends OM content:

1. `buildCompactionProjection()` — Select observations/reflections under token budget
2. `renderSummary()` — Format as `## Reflections` / `## Observations` with footer
3. Append to VCC summary

The OM injection uses relevance-tiered selection: high/critical observations always kept, medium/low scored by relevance + recency. See [[observational-memory#Projection]].

### Compaction details

The hook records the cut and handoff alongside the summary. See [[src/details.ts]] for the versioned formats and [[APPEND_COMPACTION]] for append chains.

### Zero-usage entries and overflow recovery (#8328)

Blackhole compaction entries carry zero provider usage (LLM compaction bypassed); pi ≥ 0.84.3 handles this correctly in overflow checks (upstream fix #8328).

Before pi 0.84.3, `_checkCompaction` early-returned when no assistant message had usage data, so overflow auto-compaction could never fire after a blackhole compaction — a latent stuck state. Upstream fix #8328 (commit 4495469a5) falls back to pure message-size estimates when usage is absent. Minimum pi version for correct overflow recovery: 0.84.3. See also [[observational-memory#Compaction trigger#Pi version requirement (#8328)]].

## Tail behavior

Controls how much of the recent transcript stays visible after compaction. Only applies when `compactionEngine: "blackhole"`.

| Invocation | Config | Effective |
|------------|--------|-----------|
| Manual `/blackhole` | not set | `minimal` (aggressive) |
| Manual `/blackhole` | `pi-default` | `pi-default` |
| Auto-triggered | not set | `minimal` |
| Auto-triggered | `minimal` | `minimal` |

See [[config#Compaction settings#Tail behavior]] for configuration details.

### Pre-compaction output copy (`showPreCompactionMessage`)

`tailBehavior` decides what stays in **model context**. It also decides what the terminal can still show, because Pi rebuilds the chat from the same retained entries and appends the compaction card. In `minimal` mode the last user turn and everything after it stay visible, so the answer you were reading usually survives; nothing else does.

`showPreCompactionMessage` (default `true`) fills that gap with a display-only copy: after a successful Blackhole compaction, the `session_compact` handler finds the latest eligible assistant text and, if it was dropped, appends one plain `custom` entry of type `blackhole-pre-compaction-output`.

| Aspect | Behavior |
|--------|----------|
| Storage | Plain `custom` session entry (not `custom_message`) |
| Model context | Never included — `sessionEntryToContextMessages` returns nothing for plain custom entries |
| Blackhole memory | Never included — OM serializers read only `message` and `branch_summary` (`custom_message` is excluded from observer input) |
| Cut policy | Unchanged — `firstKeptEntryId`, summary, and threshold are untouched |
| Size | 16 KiB UTF-8 cap (`[Copy truncated]` marker when hit), latest eligible assistant text, copied only when dropped |
| Content | Text only — no tool output, thinking, or images |
| Duplicates | Nothing is copied if the latest eligible answer is retained or the same compaction already has a copy; older answers are not shown after a retained newer answer |

Cost per eligible compaction: one `getBranch()`/`buildContextEntries()` read, a bounded copy, and one small session-file append. No extra model call and no token cost. See [[config#Compaction settings#`showPreCompactionMessage`]] for the setting.

## Orphan recovery

When `lastKeptEntryId` from a previous compaction no longer exists in the branch (due to manual session editing, fork navigation, or compaction), the hook recovers:

1. Detect that `lastKeptEntryId` is not in the branch
2. Resume collection from after the last compaction entry
3. Compile all messages from that point
4. Set `firstKeptEntryId=""` as sentinel (triggers orphan recovery on next compaction too if needed)

This prevents broken state after manual session editing.

### Unobserved raw tail (opt-in)

`tailBehavior: "unobserved"` retains original messages after trustworthy completed OM observation coverage, backing up to a complete user turn to avoid splitting tool interactions. Missing, invalid or disconnected coverage retains extra original history. Compaction and VCC never advance OM coverage. Pending observer input remains the original branch, including across restart and repeated compactions; no blocking observer flush is added.

The default remains `"minimal"`; `"pi-default"` is unchanged. This mode does not truncate retained tool outputs. If the raw tail plus summary cannot fit the model context minus Pi's `reserveTokens`, capacity is unknown, or no useful summary exists, Blackhole defers compaction rather than dropping the tail or invoking native summarization. Overflow recovery is the exception: after its tool-safe intra-turn cut, an empty unobserved selection retries in-house with the minimal tail cut (Pi's split-turn boundary, or compact-all when Pi offers none), and only if that cannot progress yields to Pi's native summarizer so the same oversized request is not retried unchanged. Token estimates are not a provider acceptance guarantee.
### Reusable VCC pressure fallback (opt-in)

`contextPressureFallback: "vcc"` enables a pressure fallback independently of `tailBehavior`; the default is `"off"`, so existing modes retain their behavior. A preferred context that fits is left alone. Otherwise VCC bridges older retained messages and keeps a recent raw suffix bounded by Pi's `keepRecentTokens`, using the model window minus `reserveTokens` and the current system prompt. Whole user-turn boundaries conservatively keep tool interactions together. If the newest turn cannot fit, capacity is unknown, or no useful summary is available, compaction explicitly defers. No native fallback silently drops the protected backlog.

Compaction records `om.preserveSourceHistory` as continuity intent, not observed coverage. The observer still reads original branch source entries, not VCC summaries, across compactions and restart. Pending work remains eligible even after the opt-in is disabled. No blocking observer flush is added. Estimates do not prove provider acceptance; tool schemas and provider-specific overhead can still cause an overflow.
