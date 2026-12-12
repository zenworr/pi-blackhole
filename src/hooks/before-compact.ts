/**
 * Before-compact hook — handles pi-vcc compaction + OM content injection.
 *
 * Upstream: https://github.com/sting8k/pi-vcc (src/hooks/before-compact.ts)
 * Modified by pi-vcc-om:
 * - After pi-vcc compiles its summary, calls buildCompactionProjection
 *   and renderSummary to append observations/reflections to the output.
 * - This is the single joining point between pi-vcc and OM.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "fs";
import { compile, compileHandoff } from "../core/summarize";
import {
  buildAppendOnlyDetails,
  coverageForMessages,
  projectAppendOnlyContext,
} from "../core/compaction-chain.js";
import { getModelProvider, matchesSkippedProvider } from "../core/provider-skip.js";
import type { PiVccCompactionDetails } from "../details";
import {
  buildCompactionProjection,
  priorityOverflowNote,
  renderSummary,
  renderOptionsFromConfig,
} from "../om/ledger/index.js";
import type { Runtime } from "../om/runtime.js";
import { debugLog } from "../om/debug-log.js";
import { getCooldownEntry } from "../om/cooldown.js";
import { effectiveContextWindow } from "../om/model-budget.js";
import { DEFAULTS, configFileNeedsMigration } from "../core/unified-config.js";
import { buildRetainedToolOutputProjection } from "../core/tool-output-budget.js";
import { buildGlobalIndexById, loadGlobalIndexById } from "../core/global-indices.js";
import { loadGitFileTags } from "../extract/git-status.js";
import { collectFilesTouched } from "../extract/file-touch.js";
import { isToolSafeCut } from "../core/tool-safe-cut.js";
import { observedPrefixIndex } from "../core/observation-boundary.js";
import { selectPressureTail } from "../core/context-pressure.js";
import { estimateEntryTokens, estimateStringTokens } from "../om/tokens.js";
import { findLastCompactionIndex } from "../om/ledger/progress.js";
import { effectiveBranch } from "../core/effective-branch.js";
import { CONTEXT_LABEL } from "../core/normalize.js";
import { RESUME_NOTE } from "./compaction-context.js";
import type { Entry } from "../om/ledger/types.js";

/** Count the actual host wrapper, not only the summary's text. */
const summaryContextTokens = (summary: string): number =>
  estimateStringTokens(RESUME_NOTE) +
  convertToLlm([{ role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 }]).reduce(
    (sum, message) => sum + estimateTokens(message),
    0,
  );

export const PI_VCC_COMPACT_INSTRUCTION = "__pi_vcc__";

// ── Migration reminder ────────────────────────────────────────────────────────

/** Per-session notification count for migration reminder (max 2). */
const migrationNotifyCount = new Map<string, number>();

/**
 * Show migration reminder notification if user's on-disk config still has legacy keys.
 * At most 2 notifications per session. Call after compaction completes.
 */
export function notifyMigrationReminder(
  sessionId: string,
  notify: (msg: string, level: string) => void,
): void {
  const count = migrationNotifyCount.get(sessionId) ?? 0;
  if (count >= 2) return;
  if (!configFileNeedsMigration()) return;
  migrationNotifyCount.set(sessionId, count + 1);
  notify("blackhole: Use `/blackhole configure` to save your updated configuration.", "info");
}

const formatTokens = (n: number): string => {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
};

export interface CompactionStats {
  summarized: number;
  kept: number;
  keptTokensEst: number;
  compactAll: boolean;
  totalUserTurns: number;
  keptUserTurns: number;
  requestedKeepUserTurns: number;
  keepUserTurnsExplicit: boolean;
  keepFallbackToCompactAll: boolean;
  smartKeepAdjusted: boolean;
  smartFromKeep: number;
}

/**
 * Format compaction stats for user-visible notification.
 * Example output:
 *   blackhole: 6 source entries processed; tail kept 1/4 user turns (~0.5k tok).
 */
export const formatCompactionStats = (stats: CompactionStats): string => {
  const parts: string[] = [`${stats.summarized} source entries processed`];
  parts.push(`tail kept ${stats.keptUserTurns}/${stats.totalUserTurns} user turns`);
  if (stats.smartKeepAdjusted) {
    parts.push(`smart keep:${stats.smartFromKeep}→${stats.keptUserTurns}`);
  }
  if (stats.keepFallbackToCompactAll) {
    parts.push(`compact-all`);
  }
  return `blackhole: ${parts.join("; ")} (~${formatTokens(stats.keptTokensEst)} tok).`;
};

const dbg = (debug: boolean, data: Record<string, unknown>) => {
  if (!debug) return;
  try {
    writeFileSync("/tmp/pi-blackhole-debug.json", JSON.stringify(data, null, 2));
  } catch {}
};

const previewContent = (content: unknown): string => {
  if (typeof content === "string") return content.slice(0, 300);
  if (Array.isArray(content)) {
    return content
      .map((c: any) => {
        if (c?.type === "text") return c.text ?? "";
        if (c?.type === "toolCall") return `[toolCall:${c.name}]`;
        if (c?.type === "thinking") return `[thinking]`;
        if (c?.type === "image") return `[image:${c.mimeType}]`;
        return `[${c?.type ?? "unknown"}]`;
      })
      .join("\n")
      .slice(0, 300);
  }
  return "";
};

// Keep extension messages and branch summaries distinct from actual user
// turns. Pi converts them to user-role input, but they are not user goals.
function conversationMessage(entry: Entry) {
  if (entry.type === "custom_message") {
    return {
      role: "custom",
      customType: entry.customType,
      content: entry.content,
      timestamp: Date.parse(entry.timestamp ?? ""),
    };
  }
  if (entry.type === "branch_summary" && entry.summary) {
    return {
      role: "branchSummary",
      summary: entry.summary,
      fromId: entry.fromId,
      timestamp: Date.parse(entry.timestamp ?? ""),
    };
  }
  const message = entry.message;
  if (entry.type !== "message" || !message || typeof message !== "object") return;
  if (!("role" in message)) return { ...message, role: undefined };
  if (
    message.role === "system" ||
    message.role === "compactionSummary" ||
    (message.role === "bashExecution" &&
      "excludeFromContext" in message &&
      message.excludeFromContext)
  )
    return;
  return message;
}

function summaryMessages(message: Parameters<typeof convertToLlm>[0][number]) {
  // Model conversion would relabel shell output as user-authored text.
  if (message.role === "bashExecution")
    return message.excludeFromContext
      ? []
      : [message as unknown as ReturnType<typeof convertToLlm>[number]];
  const converted = convertToLlm([message]);
  if (message.role !== "custom" && message.role !== "branchSummary") return converted;
  const label =
    message.role === "custom" ? `Custom: ${message.customType ?? "extension"}` : "Branch summary";
  return converted.map((m) => ({ ...m, [CONTEXT_LABEL]: label }));
}

export type OwnCutCancelReason = "no_live_messages" | "too_few_live_messages";

export type OwnCutResult =
  | {
      ok: true;
      messages: any[];
      /** Session entry ids backing `messages`, in the same order. */
      selectedIds: string[];
      firstKeptEntryId: string;
      compactAll: boolean;
    }
  | { ok: false; reason: OwnCutCancelReason };

export function buildOwnCut(
  branchEntries: any[],
  /** Pi's firstKeptEntryId from preparation (undefined = don't use Pi's cut). */
  piFirstKeptEntryId?: string,
  /** "pi-default" = use Pi's cut, "minimal" = keep only last user message (current). */
  tailBehavior?: "pi-default" | "minimal" | "unobserved",
  options?: {
    /** Overflow recovery may cut inside the active turn at a tool-safe
     *  assistant boundary when no user-turn boundary advanced the window. */
    allowIntraTurnCut?: boolean;
  },
): OwnCutResult {
  return cutEffectiveBranch(
    effectiveBranch(branchEntries),
    piFirstKeptEntryId,
    tailBehavior,
    options,
  );
}

function cutEffectiveBranch(
  branchEntries: Entry[],
  piFirstKeptEntryId?: string,
  tailBehavior?: "pi-default" | "minimal" | "unobserved",
  options?: { allowIntraTurnCut?: boolean; prepared?: Parameters<typeof convertToLlm>[0] },
): OwnCutResult {
  // Match Pi's retained window, including retain-none and orphaned cuts.
  const lastCompactionIdx = findLastCompactionIndex(branchEntries);
  const lastKeptId = branchEntries[lastCompactionIdx]?.firstKeptEntryId;
  const keptIndex = lastKeptId ? branchEntries.findIndex((e) => e.id === lastKeptId) : -1;
  const liveStart = keptIndex >= 0 ? keptIndex : lastCompactionIdx + 1;
  const live = branchEntries.flatMap((entry, index) => {
    if (index < liveStart) return [];
    const message = conversationMessage(entry);
    return message ? [{ id: entry.id, index, message }] : [];
  });
  if (!live.length) return { ok: false, reason: "no_live_messages" };
  const select = (cut: number, firstKeptEntryId = live[cut]?.id ?? ""): OwnCutResult => ({
    ok: true,
    messages: live.slice(0, cut).map((e) => e.message),
    selectedIds: live.slice(0, cut).map((e) => e.id),
    firstKeptEntryId,
    compactAll: firstKeptEntryId === "",
  });

  if (tailBehavior === "unobserved") {
    const boundary = observedPrefixIndex(branchEntries);
    const first = live.findIndex((e) => e.index > boundary);
    const firstUnobserved = first < 0 ? live.length - 1 : first;
    // Prefer a whole user turn. Pending injections before that user are
    // retained too; don't rewind past them to an already observed turn.
    let cut = firstUnobserved;
    while (cut > 0) {
      const { message, index } = live[cut];
      if (
        (message.role === "user" ||
          message.role === "custom" ||
          message.role === "branchSummary") &&
        isToolSafeCut(branchEntries, index)
      )
        break;
      cut--;
    }
    // On overflow, an observed prefix of one long active turn may be the
    // only available progress (#215). Never orphan a retained tool result.
    if (options?.allowIntraTurnCut && cut === 0 && firstUnobserved > 0) {
      let alt = firstUnobserved;
      while (alt > 0 && !isToolSafeCut(branchEntries, live[alt].index)) alt--;
      if (alt > 0 && live[alt].message.role !== "toolResult") cut = alt;
    }
    return select(cut);
  }

  let minimal = live.length - 1;
  while (minimal > 0 && live[minimal].message.role !== "user") minimal--;
  if (piFirstKeptEntryId) {
    const index = branchEntries.findIndex((e) => e.id === piFirstKeptEntryId);
    if (index >= liveStart) {
      // Resolve invisible bookkeeping to the next visible entry. Recovery
      // can also deliberately retain an omitted suffix with no next message.
      const cut = live.findIndex((e) => e.index >= index);
      // Pi 1.10 may back up over adjacent metadata. Honor the exact raw
      // boundary as well as the visible one. Its prepared prefix includes
      // split-turn messages but no system state or previous compaction.
      if (tailBehavior === "pi-default" && options?.prepared?.length && cut !== 0) {
        const selected = select(cut < 0 ? live.length : cut, piFirstKeptEntryId);
        const prepared = options.prepared;
        if (
          selected.ok &&
          prepared.length === selected.messages.length &&
          prepared.every((message, i) => message.role === selected.messages[i].role)
        ) {
          selected.messages = prepared;
        }
        return selected;
      }
      if (cut < 0 && branchEntries.slice(index).some((entry) => entry.type === "omitted"))
        return select(live.length, piFirstKeptEntryId);
      if (cut > 0 && (tailBehavior === "pi-default" || cut > minimal)) return select(cut);
      if (
        cut === 0 &&
        tailBehavior === "pi-default" &&
        (options?.prepared?.length ||
          minimal > 0 ||
          live[0].message.role === "custom" ||
          live[0].message.role === "branchSummary")
      ) {
        return { ok: false, reason: "too_few_live_messages" };
      }
    }
  }
  if (live.length <= 2) return { ok: false, reason: "too_few_live_messages" };
  // No later user turn: preserve the existing compact-all recovery sentinel.
  return select(minimal || live.length);
}

const REASON_MESSAGES: Record<OwnCutCancelReason, string> = {
  no_live_messages: "blackhole: Nothing to compact (no live messages)",
  too_few_live_messages:
    'blackhole: Too few live messages — Pi\'s default logic preserves visible context. Set tailBehavior to "minimal" in config to force compaction with fewer messages.',
};

/** Issue #207: `provider/id` of the active session model, or null when the
 *  host exposes no model identity. Pi's native summarizer runs on this model
 *  whenever our hook yields; virtual models re-resolve at request time, so
 *  this is the configured model, not the routed result. */
export function sessionModelIdentity(model: unknown): string | null {
  const m = model as { provider?: unknown; id?: unknown } | undefined;
  return typeof m?.provider === "string" && typeof m?.id === "string"
    ? `${m.provider}/${m.id}`
    : null;
}

/**
 * Issue #207 — call at every yield site: each `return` that hands compaction
 * back to Pi sends the summary to Pi's own summarizer, which runs on the
 * ACTIVE SESSION MODEL (pi captures `this.model` before emitting
 * session_before_compact). That is a separate ownership domain from the OM
 * worker chain — `sessionFallback` and OM candidate cooldowns never apply to
 * it. Trace the boundary so the debug log answers "which model is about to
 * summarize", and warn once per cooldown window when the session model sits
 * inside one of OUR persisted windows: the one case where the boundary is
 * actionable (switch via /model, or set compactionEngine "blackhole").
 */
function noteYieldToPiSummarizer(omRuntime: Runtime, ctx: ExtensionContext, reason: string): void {
  const identity = sessionModelIdentity(ctx.model);
  const model = ctx.model as { provider?: unknown; id?: unknown } | undefined;
  const entry =
    identity && typeof model?.provider === "string" && typeof model?.id === "string"
      ? getCooldownEntry({ provider: model.provider, id: model.id })
      : undefined;
  debugLog(
    "before_compact.yields_to_pi_summarizer",
    {
      reason,
      model: identity,
      cooldownActive: entry !== undefined,
      cooldownUntil: entry?.until,
    },
    omRuntime.config.debugLog === true,
  );
  if (!identity || !entry) return;
  // One warning per cooldown window (appendFallbackNotified convention): a
  // fresh window after this one expires can announce again.
  const noticeKey = `yield-cooldown:${identity}:${entry.until}`;
  if (omRuntime.yieldCooldownNoticeKey === noticeKey) return;
  omRuntime.yieldCooldownNoticeKey = noticeKey;
  ctx.ui?.notify?.(
    `blackhole: compaction yielded to Pi — Pi's summarizer will use the session model ${identity}, which is in a cooldown window until ${entry.until}. Switch with /model, or set compactionEngine "blackhole" to keep summarization off the session model.`,
    "warning",
  );
}

export const registerBeforeCompactHook = (pi: ExtensionAPI, omRuntime: Runtime) => {
  pi.on("session_before_compact", (event, ctx) => {
    const { preparation, customInstructions } = event;
    const isPiVcc = customInstructions === PI_VCC_COMPACT_INSTRUCTION;

    // Establish attribution for this attempt before config/context access can
    // throw. Every attempt overwrites stale state; success/failure hooks consume it.
    omRuntime.compactWasPiVcc = isPiVcc;
    omRuntime.lastCompactCancelled = false;
    omRuntime.ensureConfig(ctx.cwd ?? process.cwd(), (msg) => ctx.ui?.notify?.(msg, "warning"));
    const trace = (ev: string, d?: Record<string, unknown>) =>
      debugLog(ev, d, omRuntime.config.debugLog === true);

    // Provider-aware skip: another engine owns compaction for this provider
    // (e.g. pi-codex-compaction for OpenAI Codex). Step aside entirely so
    // exactly one compaction engine acts per turn, regardless of extension
    // registration order. Applies to auto and explicit (/blackhole) paths.
    // EXPERIMENTAL compat shim — do not extend; see src/core/provider-skip.ts.
    if (matchesSkippedProvider(omRuntime.config, ctx.model)) {
      trace("before_compact.provider_skipped", {
        provider: getModelProvider(ctx.model),
        skipForProviders: omRuntime.config.skipForProviders,
      });
      noteYieldToPiSummarizer(omRuntime, ctx, "provider_skipped");
      return;
    }

    trace("before_compact.enter", {
      customInstructions,
      isPiVcc,
      overrideDefaultCompaction: omRuntime.config.overrideDefaultCompaction,
      manualMode:
        omRuntime.config.compaction === "manual" || omRuntime.config.noAutoCompact === true,
      branchLength: event.branchEntries.length,
      hasPreviousSummary: !!preparation.previousSummary,
      model: sessionModelIdentity(ctx.model),
    });

    // Always handle explicit /blackhole marker.
    // Otherwise, only handle when user opted in via settings.

    // NEW: Unified compaction guards
    // compaction "off": blackhole skips auto-triggered, but /blackhole still uses blackhole pipeline
    if (omRuntime.config.compaction === "off" && !isPiVcc) {
      trace("before_compact.return_early", { reason: "compaction_off" });
      noteYieldToPiSummarizer(omRuntime, ctx, "compaction_off");
      return;
    }

    // compactionEngine "pi-default" means let Pi handle auto-triggered compactions
    if (omRuntime.config.compactionEngine === "pi-default" && !isPiVcc) {
      trace("before_compact.return_early", {
        reason: "compactionEngine_pi_default",
      });
      noteYieldToPiSummarizer(omRuntime, ctx, "compactionEngine_pi_default");
      return;
    }

    // compaction "manual": /compact falls through to Pi, /blackhole still works
    if (omRuntime.config.compaction === "manual" && !isPiVcc) {
      trace("before_compact.return_early", { reason: "compaction_manual" });
      noteYieldToPiSummarizer(omRuntime, ctx, "compaction_manual");
      return;
    }

    // LEGACY: old config key guards — only apply when new keys are absent (unmigrated config)
    if (
      omRuntime.config.compaction === undefined &&
      omRuntime.config.compactionEngine === undefined
    ) {
      if (!isPiVcc && !omRuntime.config.overrideDefaultCompaction) {
        trace("before_compact.return_early", {
          reason: "overrideDefaultCompaction=false and not /blackhole",
        });
        noteYieldToPiSummarizer(omRuntime, ctx, "overrideDefaultCompaction=false");
        return;
      }

      if (
        (omRuntime.config.compaction === "manual" || omRuntime.config.noAutoCompact) &&
        !isPiVcc
      ) {
        trace("before_compact.cancel", {
          reason: "manual mode and not /blackhole",
        });
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
    }

    // Determine effective tail behavior for buildOwnCut
    // Both /blackhole and auto-triggered default to "minimal" (aggressive cut);
    // users can opt into "pi-default" (gentler) by setting tailBehavior in config.
    const effectiveTailBehavior = omRuntime.config.tailBehavior ?? "minimal";

    trace("before_compact.tail_behavior", {
      effectiveTailBehavior,
      configTailBehavior: omRuntime.config.tailBehavior,
      isPiVcc,
      piFirstKeptEntryId: preparation.firstKeptEntryId,
    });

    const branchEntries = effectiveBranch(event.branchEntries);
    const allowIntraTurnCut = event.reason === "overflow";
    let ownCut = cutEffectiveBranch(
      branchEntries,
      preparation.firstKeptEntryId,
      effectiveTailBehavior,
      {
        allowIntraTurnCut,
        prepared:
          effectiveTailBehavior === "pi-default"
            ? [
                ...(preparation.messagesToSummarize ?? []),
                ...(preparation.turnPrefixMessages ?? []),
              ]
            : undefined,
      },
    );
    if (!ownCut.ok) {
      const lastComp = [...branchEntries].reverse().find((e: any) => e.type === "compaction");
      const lastCompIdx = lastComp ? (branchEntries as any[]).indexOf(lastComp) : -1;

      // Recompute liveMessages view (same logic as buildOwnCut) for diagnostic
      const lastKeptId: string | undefined = (lastComp as any)?.firstKeptEntryId;
      const hasPriorCompaction = lastCompIdx >= 0;
      const hasValidKeptId =
        !!lastKeptId && (branchEntries as any[]).some((e: any) => e.id === lastKeptId);
      const diagOrphan = hasPriorCompaction && !hasValidKeptId;
      const liveRoles: string[] = [];
      if (diagOrphan) {
        for (let i = lastCompIdx + 1; i < branchEntries.length; i++) {
          const e = (branchEntries as any[])[i];
          if (e.type === "compaction") continue;
          if (e.type === "message" && e.message) liveRoles.push(e.message.role);
        }
      } else {
        let foundKept = !lastKeptId;
        for (const e of branchEntries as any[]) {
          if (!foundKept && e.id === lastKeptId) foundKept = true;
          if (!foundKept) continue;
          if (e.type === "compaction") continue;
          if (e.type === "message" && e.message) liveRoles.push(e.message.role);
        }
      }
      const userIndices = liveRoles.reduce<number[]>(
        (acc, r, i) => (r === "user" ? (acc.push(i), acc) : acc),
        [],
      );

      dbg(omRuntime.config.debug, {
        cancelled: true,
        reason: ownCut.reason,
        isPiVcc,
        counts: {
          total: branchEntries.length,
          messages: (branchEntries as any[]).filter((e: any) => e.type === "message").length,
          compactions: (branchEntries as any[]).filter((e: any) => e.type === "compaction").length,
          entriesAfterLastCompaction:
            lastCompIdx >= 0 ? branchEntries.length - lastCompIdx - 1 : null,
        },
        liveMessages: {
          count: liveRoles.length,
          userCount: userIndices.length,
          firstUserIdx: userIndices[0] ?? null,
          lastUserIdx: userIndices[userIndices.length - 1] ?? null,
          roleSequence:
            liveRoles.length <= 30
              ? liveRoles
              : [...liveRoles.slice(0, 10), "...", ...liveRoles.slice(-10)],
        },
        lastCompaction: lastComp
          ? {
              hasFirstKeptEntryId: !!(lastComp as any).firstKeptEntryId,
              foundInBranch: (lastComp as any).firstKeptEntryId
                ? (branchEntries as any[]).some(
                    (e: any) => e.id === (lastComp as any).firstKeptEntryId,
                  )
                : null,
            }
          : null,
        tail: (branchEntries as any[]).slice(-5).map((e: any) => ({
          type: e.type,
          role: e.type === "message" ? e.message?.role : undefined,
          hasContent: e.type === "message" ? e.message?.content != null : undefined,
        })),
      });

      trace("before_compact.cancel", { reason: ownCut.reason, isPiVcc });
      try {
        ctx?.ui?.notify?.(REASON_MESSAGES[ownCut.reason], "warning");
      } catch {}
      omRuntime.lastCompactCancelled = true;
      return { cancel: true };
    }

    // On overflow, an unobserved cut that selects nothing cannot advance
    // firstKept; the same raw window would remain. Before yielding to Pi's
    // summarizer, try the minimal tail cut in-house: it can honor Pi's
    // split-turn boundary even when unobserved has no usable user-turn
    // boundary (#219). Non-overflow compaction keeps the unobserved retention
    // contract and defers instead.
    if (
      event.reason === "overflow" &&
      effectiveTailBehavior === "unobserved" &&
      !ownCut.compactAll &&
      ownCut.selectedIds.length === 0
    ) {
      const minimalCut = cutEffectiveBranch(branchEntries, preparation.firstKeptEntryId, "minimal");
      if (minimalCut.ok && (minimalCut.compactAll || minimalCut.selectedIds.length > 0)) {
        ownCut = minimalCut;
        trace("before_compact.unobserved_minimal_fallback", {
          firstKeptEntryId: minimalCut.firstKeptEntryId,
          selected: minimalCut.selectedIds.length,
          compactAll: minimalCut.compactAll,
        });
        ctx.ui?.notify?.(
          "blackhole: unobserved tail cannot advance; using the minimal tail cut to recover from overflow.",
          "warning",
        );
      } else {
        trace("before_compact.unobserved_minimal_fallback", {
          ok: false,
          reason: minimalCut.ok ? "empty_selection" : minimalCut.reason,
        });
      }
    }

    const priorCut = branchEntries[findLastCompactionIndex(branchEntries)];
    const priorDetails = priorCut?.details as { compactor?: string; handoff?: unknown } | undefined;
    const previousState =
      priorDetails?.compactor === "blackhole" && priorCut.summary === preparation.previousSummary
        ? priorDetails.handoff
        : undefined;
    const pressureEnabled = omRuntime.config.contextPressureFallback === "vcc";
    let pressureBridged = false;
    if (pressureEnabled) {
      const preferredCut = ownCut;
      const originalSelected = new Map(
        preferredCut.selectedIds.map((id, i) => [id, preferredCut.messages[i]]),
      );
      const preferredIndex = branchEntries.findIndex(
        (entry) => entry.id === preferredCut.firstKeptEntryId,
      );
      const candidateEntries = (id: string) => {
        const end =
          id === "" ? branchEntries.length : branchEntries.findIndex((entry) => entry.id === id);
        return branchEntries.flatMap((entry, index) => {
          if (
            !originalSelected.has(entry.id) &&
            !(preferredIndex >= 0 && index >= preferredIndex && index < end)
          )
            return [];
          const message = originalSelected.get(entry.id) ?? conversationMessage(entry);
          return message ? [{ id: entry.id, message }] : [];
        });
      };
      const pressure = selectPressureTail({
        entries: branchEntries,
        firstKeptEntryId: preferredCut.firstKeptEntryId,
        contextWindow:
          ctx.model && Number.isFinite(ctx.model.contextWindow) && ctx.model.contextWindow > 0
            ? effectiveContextWindow(ctx.model)
            : undefined,
        reserveTokens:
          (preparation.settings?.reserveTokens ?? Number.NaN) +
          estimateStringTokens(ctx.getSystemPrompt?.() ?? ""),
        keepRecentTokens: preparation.settings?.keepRecentTokens ?? Number.NaN,
        summaryTokens: (id) => {
          const sources = candidateEntries(id);
          const messages = sources.flatMap((entry) => summaryMessages(entry.message));
          const summary = compile({
            messages,
            previousSummary: preparation.previousSummary,
            previousState,
            cwd: ctx.cwd ?? process.cwd(),
          });
          const projectionBoundary =
            effectiveTailBehavior === "unobserved"
              ? (branchEntries[observedPrefixIndex(branchEntries)]?.id ?? id)
              : id;
          const projection = buildCompactionProjection(branchEntries, projectionBoundary, {
            observationsPoolMaxTokens: omRuntime.config.observationsPoolMaxTokens,
            reflectionsPoolMaxTokens:
              omRuntime.config.reflectionsPoolMaxTokens ?? DEFAULTS.reflectionsPoolMaxTokens,
            fullFoldAlways: omRuntime.config.fullFoldAlways,
            reflectionTimestamps: omRuntime.config.reflectionTimestamps,
            reflectionSupersedes: omRuntime.config.reflectionSupersedes,
          });
          return summaryContextTokens(
            summary +
              "\n\n" +
              renderSummary(
                omRuntime.isMemoryEnabled(ctx) ? projection.reflections : [],
                omRuntime.isMemoryEnabled(ctx) ? projection.observations : [],
                renderOptionsFromConfig(omRuntime.config),
              ),
          );
        },
      });
      if (!pressure.ok) {
        // On overflow, cancelling here leaves the same oversized context for the
        // retry. Delegate to Pi, which can split the turn at assistant cut points
        // and reads raw messages (#215).
        if (event.reason === "overflow") {
          trace("before_compact.yield_to_pi_overflow", { reason: `pressure_${pressure.reason}` });
          noteYieldToPiSummarizer(omRuntime, ctx, `pressure_${pressure.reason}_overflow`);
          ctx.ui?.notify?.(
            "blackhole: no safe fitting raw tail; yielding this compaction to Pi's summarizer to recover.",
            "warning",
          );
          omRuntime.lastCompactCancelled = false;
          return;
        }
        trace("before_compact.cancel", { reason: pressure.reason });
        ctx.ui?.notify?.(
          "blackhole: context pressure fallback deferred; no safe fitting raw tail or capacity is unknown.",
          "warning",
        );
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
      pressureBridged = pressure.bridgedIds.length > 0;
      if (pressureBridged) {
        const selected = candidateEntries(pressure.firstKeptEntryId);
        ownCut = {
          ok: true,
          messages: selected.map((entry) => entry.message),
          selectedIds: selected.map((entry) => entry.id),
          firstKeptEntryId: pressure.firstKeptEntryId,
          compactAll: false,
        };
      }
    }

    // A cut that selects nothing cannot move firstKept: the same summary and
    // the same raw tail would be written again. On overflow, no amount of
    // re-summarizing helps — yield to Pi, which can split the turn and reads
    // the raw messages. Otherwise keep the active window intact and wait for
    // an observed/turn boundary instead of writing a no-op compaction (#215).
    if (
      effectiveTailBehavior === "unobserved" &&
      !ownCut.compactAll &&
      ownCut.selectedIds.length === 0
    ) {
      if (allowIntraTurnCut) {
        trace("before_compact.yield_to_pi_overflow", { reason: "no_unobserved_progress" });
        noteYieldToPiSummarizer(omRuntime, ctx, "unobserved_no_progress_overflow");
        ctx.ui?.notify?.(
          "blackhole: no observed cut can free space inside the active turn; yielding this compaction to Pi's summarizer to recover.",
          "warning",
        );
        omRuntime.lastCompactCancelled = false;
        return;
      }
      trace("before_compact.cancel", { reason: "no_unobserved_progress" });
      ctx.ui?.notify?.(
        "blackhole: unobserved tail preserved; no newly observed content can be summarized yet, keeping the active window intact.",
        "warning",
      );
      omRuntime.lastCompactCancelled = true;
      return { cancel: true };
    }

    trace("before_compact.proceeding", {
      messageCount: ownCut.messages.length,
      firstKeptEntryId: ownCut.firstKeptEntryId,
      compactAll: ownCut.compactAll,
      isPiVcc,
    });

    const agentMessages = ownCut.messages;
    const agentSelectedIds = ownCut.selectedIds;
    const firstKeptEntryId = ownCut.firstKeptEntryId;

    // ── Session-global indices for summary refs ──────────────────────
    // Recall numbers messages across the whole session file (all windows,
    // all branches); the selected window is zero-based. Map each selected
    // entry id to its global index so emitted (#N) refs resolve via recall.
    // Primary source is the in-memory tree (file order, synchronously
    // persisted); the session file is the fallback. convertToLlm is
    // elementwise (drops/replaces per message, order preserved), so align by
    // converting singletons — never by position.
    let globalIndexById: Map<string, number> | undefined;
    let allEntries: Entry[] = [];
    try {
      const all = ctx.sessionManager?.getEntries?.();
      if (Array.isArray(all)) {
        allEntries = all;
        globalIndexById = buildGlobalIndexById(all, ctx.sessionManager.getHeader?.());
      }
    } catch {
      globalIndexById = undefined;
    }
    if (!globalIndexById) {
      try {
        const sf = (ctx as any)?.sessionManager?.getSessionFile?.();
        if (typeof sf === "string" && sf) globalIndexById = loadGlobalIndexById(sf);
      } catch {
        globalIndexById = undefined;
      }
    }
    const convertedWithIndices: Array<{ message: any; sourceIndex: number | undefined }> = [];
    for (let i = 0; i < agentMessages.length; i++) {
      let converted: any[];
      try {
        converted = summaryMessages(agentMessages[i]);
      } catch {
        continue;
      }
      if (converted.length === 0) continue;
      const id = agentSelectedIds[i];
      convertedWithIndices.push({
        message: converted[0],
        sourceIndex: typeof id === "string" ? globalIndexById?.get(id) : undefined,
      });
    }
    const messages = convertedWithIndices.map((x) => x.message);
    // No map at all (facades without entries/file) keeps the legacy
    // positional behavior. A present map with a missing id yields undefined
    // for that position, which renderers display as no ref (fail-closed).
    // Parallel to `messages` by construction.
    const sourceIndices =
      globalIndexById === undefined ? undefined : convertedWithIndices.map((x) => x.sourceIndex);

    // Count kept messages and estimate tokens
    const keptIdx = (branchEntries as any[]).findIndex((e: any) => e.id === firstKeptEntryId);
    const keptEntries =
      keptIdx >= 0
        ? (branchEntries as any[]).slice(keptIdx).filter((e: any) => e.type === "message")
        : [];
    const keptChars = keptEntries.reduce((sum: number, e: any) => {
      const c = e.message?.content;
      if (typeof c === "string") return sum + c.length;
      if (Array.isArray(c))
        return (
          sum +
          c.reduce((s: number, p: any) => {
            if (p.text) return s + p.text.length;
            if (p.type === "toolCall")
              return (
                s +
                (p.name?.length ?? 0) +
                (typeof p.input === "string"
                  ? p.input.length
                  : JSON.stringify(p.input ?? "").length)
              );
            if (p.type === "toolResult")
              return (
                s +
                (typeof p.content === "string"
                  ? p.content.length
                  : JSON.stringify(p.content ?? "").length)
              );
            return s;
          }, 0)
        );
      return sum;
    }, 0);
    const totalUserTurns = (branchEntries as any[]).filter(
      (e: any) => e.type === "message" && e.message?.role === "user",
    ).length;
    const keptUserTurns = ownCut.compactAll
      ? 0
      : (branchEntries as any[])
          .slice(keptIdx)
          .filter((e: any) => e.type === "message" && e.message?.role === "user").length;
    omRuntime.compactionStats = {
      summarized: agentMessages.length,
      kept: keptEntries.length,
      keptTokensEst: Math.round(keptChars / 4),
      compactAll: ownCut.compactAll,
      totalUserTurns,
      keptUserTurns,
      requestedKeepUserTurns: 1,
      keepUserTurnsExplicit: false,
      keepFallbackToCompactAll: ownCut.compactAll,
      smartKeepAdjusted: false,
      smartFromKeep: 1,
    };

    // Pi seeds include failed attempts and may describe a different cut.
    // Use the tool results from the selected window.
    // Git working-tree tags for fresh-window annotations; empty (no
    // annotations) outside a repo or if git fails.
    const gitTags = loadGitFileTags(ctx.cwd ?? process.cwd());
    const {
      summary,
      state: handoff,
      body: aggregateSummary,
      segment: freshSegmentSummary,
      footer,
    } = compileHandoff(
      {
        messages,
        previousSummary: preparation.previousSummary,
        previousState,
        sourceIndices,
        touchMessages: agentMessages,
        cwd: ctx.cwd ?? process.cwd(),
        gitTags,
      },
      omRuntime.config.compactionSummaryMode === "append",
    );

    const branchIds = branchEntries.map((e: any) => e.id);
    const cutIdx = branchIds.indexOf(firstKeptEntryId);
    const cutWindow =
      cutIdx >= 0
        ? branchEntries
            .slice(Math.max(0, cutIdx - 3), Math.min(branchEntries.length, cutIdx + 3))
            .map((e: any) => ({
              id: e.id,
              type: e.type,
              role: e.type === "message" ? e.message?.role : undefined,
              preview: e.type === "message" ? previewContent(e.message?.content) : undefined,
            }))
        : [];

    dbg(omRuntime.config.debug, {
      usedOwnCut: true,
      messagesToSummarize: agentMessages.length,
      messagesPreviewHead: agentMessages.slice(0, 3).map((m: any) => ({
        role: m.role,
        preview: previewContent(m.content),
      })),
      messagesPreviewTail: agentMessages.slice(-3).map((m: any) => ({
        role: m.role,
        preview: previewContent(m.content),
      })),
      convertedMessages: messages.length,
      firstKeptEntryId,
      cutWindow,
      tokensBefore: preparation.tokensBefore,
      summaryLength: summary.length,
      summaryPreview: summary.slice(0, 500),
      sections: [...summary.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]),
    });

    // The trace call below applies the debugLog flag internally, but its
    // argument object is evaluated eagerly — gate the diagnostic collection
    // here so it costs nothing when debugging is off.
    const debugLogEnabled = omRuntime.config.debugLog === true;
    trace("before_compact.summary_generated", {
      summaryLength: summary.length,
      messageCount: agentMessages.length,
      // Live attribution signal (#105): how many files the touch collector
      // saw in the raw pre-conversion messages. A 0 here alongside a rich
      // window means the in-memory toolCall block shape differs from the
      // serialized JSONL shape the collector was built against. Computed only
      // when debugLog is enabled (zero cost by default, and no duplicate of
      // the collection pass inside compile → buildSections).
      filesTouchedCount: !debugLogEnabled
        ? undefined
        : (() => {
            try {
              return collectFilesTouched(agentMessages, ctx.cwd ?? process.cwd()).length;
            } catch {
              return undefined;
            }
          })(),
    });

    const retainedToolOutputProjection =
      effectiveTailBehavior === "unobserved" || pressureBridged
        ? undefined
        : buildRetainedToolOutputProjection(
            keptEntries,
            allEntries,
            omRuntime.config.retainedToolOutputMaxTokens,
            globalIndexById ?? new Map(),
          );
    trace("before_compact.tool_output_budget", {
      retainedTokens: retainedToolOutputProjection?.retainedTokens,
      omittedTokens: retainedToolOutputProjection?.omittedTokens,
      omittedCount: retainedToolOutputProjection?.omissions.length,
      pendingCount: retainedToolOutputProjection?.pendingCount,
    });

    const legacyDetails: PiVccCompactionDetails = {
      compactor: "blackhole",
      version: 1,
      sections: [...summary.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]),
      sourceMessageCount: agentMessages.length,
      previousSummaryUsed: Boolean(preparation.previousSummary),
      retainedToolOutputProjection,
    };

    // ── Inject observational-memory content ───────────────────────────
    let omContent: string;
    let omDetails: Record<string, unknown> | undefined;
    let omHasContent = false;
    trace("before_compact.om_injection", {
      memoryEnabled: omRuntime.isMemoryEnabled(ctx),
    });
    if (omRuntime.isMemoryEnabled(ctx)) {
      // A conservative tool-safe cut can precede the completed batch end.
      // Include completed OM facts even when that means duplicating a little
      // retained raw evidence; never lose earlier facts from a straddling batch.
      const omBoundary =
        effectiveTailBehavior === "unobserved"
          ? (branchEntries[observedPrefixIndex(branchEntries)]?.id ?? firstKeptEntryId)
          : firstKeptEntryId;
      const projection = buildCompactionProjection(branchEntries as any[], omBoundary, {
        observationsPoolMaxTokens: omRuntime.config.observationsPoolMaxTokens,
        reflectionsPoolMaxTokens:
          omRuntime.config.reflectionsPoolMaxTokens ?? DEFAULTS.reflectionsPoolMaxTokens,
        fullFoldAlways: omRuntime.config.fullFoldAlways,
        reflectionTimestamps: omRuntime.config.reflectionTimestamps,
        reflectionSupersedes: omRuntime.config.reflectionSupersedes,
      });
      omContent = renderSummary(
        projection.reflections,
        projection.observations,
        renderOptionsFromConfig(omRuntime.config),
      );
      omDetails = projection.details;
      omHasContent = projection.reflections.length > 0 || projection.observations.length > 0;
      // #208: report priority reflections (e.g. active user restrictions)
      // that could not fit the bounded pool, instead of silently evicting
      // them behind newer ordinary reflections.
      // Deliberately NOT counted into omHasContent below: a pointer-only
      // note is not replacement content. With an empty VCC summary the
      // empty-summary gates keep deferring (raw tail stays, restrictions
      // included) or delegating to Pi's summarizer (which reads the raw
      // restriction text); owning a compaction that replaces that text with
      // a recall pointer would be the worse trade.
      const overflowNote = priorityOverflowNote(projection.priorityOverflow);
      if (overflowNote) {
        trace("before_compact.reflection_priority_overflow", {
          count: projection.priorityOverflow.length,
          ids: projection.priorityOverflow.map((reflection) => reflection.id),
        });
        omContent += `\n\n${overflowNote}`;
      }
    } else {
      omContent = renderSummary([], []);
    }

    // An empty replacement summary would discard the context Pi's native
    // compactor is designed to preserve. Decline ownership only when neither
    // Blackhole's VCC summary nor the OM projection produced any content;
    // non-empty Blackhole summaries retain the existing deterministic path.
    // (renderSummary([], []) always emits the OM recall footer, so the check
    // must not key off footer-inclusive omContent.)
    const fallbackSummary = summary + "\n\n" + omContent;
    if (effectiveTailBehavior === "unobserved") {
      const window =
        ctx.model && Number.isFinite(ctx.model.contextWindow) && ctx.model.contextWindow > 0
          ? effectiveContextWindow(ctx.model)
          : undefined;
      const reserve = preparation.settings?.reserveTokens ?? 0;
      const estimated =
        estimateStringTokens(ctx.getSystemPrompt?.() ?? "") +
        summaryContextTokens(fallbackSummary) +
        (keptIdx >= 0 ? branchEntries.slice(keptIdx) : []).reduce(
          (total, entry) => total + estimateEntryTokens(entry),
          0,
        );
      if (
        !window ||
        estimated > window - reserve ||
        (summary.trim().length === 0 && !omHasContent)
      ) {
        // An overflow request cannot be recovered by preserving the tail: the
        // next request would fail again with the same context. Hand the
        // compaction to Pi's native summarizer, which can split the active
        // turn at assistant cut points and reads the raw (even unobserved)
        // messages. Cancelling here leaves the session permanently over the
        // window (#215).
        if (event.reason === "overflow") {
          trace("before_compact.yield_to_pi_overflow", {
            reason: "unobserved_context_unavailable",
            estimated,
            window,
            reserve,
          });
          noteYieldToPiSummarizer(omRuntime, ctx, "unobserved_context_unavailable_overflow");
          ctx.ui?.notify?.(
            "blackhole: active context exceeds the window; yielding this compaction to Pi's summarizer to recover.",
            "warning",
          );
          omRuntime.lastCompactCancelled = false;
          return;
        }
        trace("before_compact.cancel", { reason: "unobserved_context_unavailable", estimated });
        ctx.ui?.notify?.(
          "blackhole: unobserved tail preserved; compaction deferred (no useful summary or insufficient known context capacity).",
          "warning",
        );
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
    }
    if (pressureEnabled && summary.trim().length === 0 && !omHasContent) {
      ctx.ui?.notify?.(
        "blackhole: context pressure fallback deferred; no useful summary.",
        "warning",
      );
      omRuntime.lastCompactCancelled = true;
      return { cancel: true };
    }
    if (summary.trim().length === 0 && !omHasContent) {
      // Returning undefined delegates to Pi's native summarizer:
      // ExtensionHandler permits void, and pi only acts on result?.compaction.
      trace("before_compact.native_fallback", {
        reason: "empty_blackhole_summary",
      });
      noteYieldToPiSummarizer(omRuntime, ctx, "empty_blackhole_summary");
      return;
    }

    const warnAppendFallback = (reason: string) => {
      trace("before_compact.append_fallback", { reason });
      if (omRuntime.appendFallbackNotified) return;
      omRuntime.appendFallbackNotified = true;
      ctx?.ui?.notify?.(
        `pi-blackhole: append summary mode fell back to a complete replacement summary (${reason}); run /blackhole to rebase back into append segments`,
        "warning",
      );
    };
    let details: PiVccCompactionDetails = legacyDetails;
    if (omRuntime.config.compactionSummaryMode === "append") {
      const currentCoverage = coverageForMessages(
        branchEntries as any[],
        agentSelectedIds,
        firstKeptEntryId,
      );
      const hasPriorCompaction = branchEntries.some((entry) => entry.type === "compaction");
      const hasCompletePreviousSummary =
        !hasPriorCompaction || Boolean(preparation.previousSummary);
      if (
        currentCoverage &&
        freshSegmentSummary.trim().length > 0 &&
        aggregateSummary.length > 0 &&
        hasCompletePreviousSummary
      ) {
        const trailingSummary = [footer, omContent]
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .join("\n\n");
        try {
          const result = buildAppendOnlyDetails({
            branchEntries: branchEntries as any[],
            manualRebase: isPiVcc || pressureBridged,
            freshSummary: freshSegmentSummary,
            aggregateSummary,
            trailingSummary,
            currentCoverage,
            tokensBefore: preparation.tokensBefore,
            sections: legacyDetails.sections,
            previousSummaryUsed: legacyDetails.previousSummaryUsed,
            retainedToolOutputProjection,
            model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
            contextWindowTokens:
              ctx.model && Number.isFinite(ctx.model.contextWindow) && ctx.model.contextWindow > 0
                ? effectiveContextWindow(ctx.model)
                : undefined,
            reserveTokens: preparation.settings?.reserveTokens,
            overflow: event.reason === "overflow",
          });
          details = result.details;
          trace("before_compact.append_decision", {
            ...result.decision,
            observationBudget: omRuntime.config.observationsPoolMaxTokens,
            reflectionBudget:
              omRuntime.config.reflectionsPoolMaxTokens ?? DEFAULTS.reflectionsPoolMaxTokens,
          });
          if (result.decision.insufficientRecovery) {
            ctx.ui?.notify?.(
              "blackhole: estimated context still exceeds available capacity after compaction; Pi overflow retry/error handling remains in control",
              "warning",
            );
          }
        } catch (error) {
          warnAppendFallback(
            `invalid-chain: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        warnAppendFallback(
          !currentCoverage
            ? "coverage"
            : !hasCompletePreviousSummary
              ? "missing-previous-summary"
              : "empty-summary",
        );
      }
    }
    if (pressureEnabled) {
      // Final render is authoritative: refs, OM and append metadata can cost more
      // than the candidate estimate. Never publish a knowingly oversized cut.
      const estimated =
        estimateStringTokens(ctx.getSystemPrompt?.() ?? "") +
        summaryContextTokens(fallbackSummary) +
        (keptIdx >= 0 ? branchEntries.slice(keptIdx) : []).reduce(
          (total, entry) => total + estimateEntryTokens(entry),
          0,
        );
      const capacity =
        (ctx.model ? effectiveContextWindow(ctx.model) : 0) -
        (preparation.settings?.reserveTokens ?? 0);
      if (estimated > capacity) {
        ctx.ui?.notify?.(
          "blackhole: context pressure fallback deferred; final summary and raw tail exceed capacity.",
          "warning",
        );
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
    }
    if ((effectiveTailBehavior === "unobserved" || pressureEnabled) && details.version === 2) {
      let candidateId = "blackhole-pressure-candidate";
      while (branchEntries.some((entry) => entry.id === candidateId)) candidateId += "-";
      const candidateMessages = projectAppendOnlyContext(
        [{ role: "compactionSummary", summary: fallbackSummary, tokensBefore: 0, timestamp: 0 }],
        [
          ...event.branchEntries,
          {
            id: candidateId,
            type: "compaction",
            summary: fallbackSummary,
            firstKeptEntryId,
            details,
          },
        ],
      );
      const summaryTokens =
        estimateStringTokens(RESUME_NOTE) +
        convertToLlm(candidateMessages).reduce(
          (total, message) => total + estimateTokens(message),
          0,
        );
      const rawTokens = (keptIdx >= 0 ? branchEntries.slice(keptIdx) : []).reduce(
        (total, entry) => total + estimateEntryTokens(entry),
        0,
      );
      const capacity =
        (ctx.model ? effectiveContextWindow(ctx.model) : 0) -
        (preparation.settings?.reserveTokens ?? 0) -
        estimateStringTokens(ctx.getSystemPrompt?.() ?? "");
      if (summaryTokens + rawTokens > capacity) {
        ctx.ui?.notify?.(
          "blackhole: compaction deferred; append context and raw tail exceed capacity.",
          "warning",
        );
        omRuntime.lastCompactCancelled = true;
        return { cancel: true };
      }
    }
    return {
      compaction: {
        summary: fallbackSummary,
        details: {
          ...details,
          handoff,
          "om.folded": omDetails,
          ...(effectiveTailBehavior === "unobserved" || pressureEnabled
            ? { "om.preserveSourceHistory": true }
            : {}),
        },
        tokensBefore: preparation.tokensBefore,
        firstKeptEntryId,
      },
    };
  });

  // Fire success toast for /compact path only (delayed to let UI settle).
  // /blackhole path uses its own onComplete callback in the command handler.
  pi.on("session_compact", (event, ctx) => {
    const compactWasPiVcc = omRuntime.compactWasPiVcc;
    omRuntime.compactWasPiVcc = false;
    if (!event.fromExtension) return;
    if (compactWasPiVcc) return; // /blackhole handles its own toast via onComplete
    const stats = omRuntime.compactionStats;
    if (!stats) return;
    const sessionId = ctx.sessionManager.getSessionId();
    setTimeout(() => {
      try {
        ctx?.ui?.notify?.(formatCompactionStats(stats), "info");
        notifyMigrationReminder(sessionId, (msg, level) => ctx?.ui?.notify?.(msg, level as any));
      } catch {}
    }, 500);
  });
};
