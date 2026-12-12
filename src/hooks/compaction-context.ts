import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { findLatestCompactionEntry, projectAppendOnlyContext } from "../core/compaction-chain.js";
import {
  applyRetainedToolOutputProjection,
  isRetainedToolOutputProjection,
} from "../core/tool-output-budget.js";
import { isPiVccCompactionDetailsV2 } from "../details.js";
import { debugLog } from "../om/debug-log.js";
import type { Runtime } from "../om/runtime.js";

export const RESUME_NOTE =
  "Blackhole: context was just compacted. This is a reminder, not a new request. " +
  "Re-establish the current objective and constraints from the latest user messages. " +
  "Check which actions actually finished; use recall for missing or conflicting details before repeating work.";

// Derive freshness from the active branch, not from a flag consumed on context
// reads (including cache warming). Survives resume, navigation and failed requests.
function firstResponsePending(branch: any[], cut: any): boolean {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry === cut) return true;
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const reason = entry.message.stopReason;
    if (reason !== "error" && reason !== "aborted") return false;
  }
  return false;
}

/** Replay persisted compaction state without moving it between provider calls. */
export function registerCompactionContextHook(pi: ExtensionAPI, runtime: Runtime): void {
  const project = (event: any, ctx: any) => {
    // Pi restores and consolidates system/tool declarations when an ordinary
    // context handler changes anything. Use its full-transcript hook on hosts
    // with session projection, preserving positions even on the first request.
    if (
      (event.type === "context_with_system") !==
      (typeof ctx.sessionManager?.buildSessionProjection === "function")
    )
      return;
    runtime.ensureConfig(ctx.cwd ?? process.cwd());
    const dbg = (ev: string, data?: Record<string, unknown>) =>
      debugLog(ev, data, runtime.config.debugLog === true);
    let branchEntries: any[];
    let projected: any[] = event.messages;
    let latest: any;
    try {
      branchEntries = ctx.sessionManager.getBranch();
      latest = findLatestCompactionEntry(branchEntries);
      projected = projectAppendOnlyContext(projected, branchEntries);
    } catch (error) {
      // Keep Pi's complete fallback summary if the projection cannot be built.
      dbg("compaction_context.projection_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (isPiVccCompactionDetailsV2(latest?.details) && projected === event.messages) {
      return;
    }

    const persistedProjection = (latest?.details as any)?.retainedToolOutputProjection;
    if (isRetainedToolOutputProjection(persistedProjection)) {
      try {
        projected = applyRetainedToolOutputProjection(
          projected,
          branchEntries,
          persistedProjection,
        );
      } catch (error) {
        dbg("compaction_context.tool_output_projection_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // A transient suffix leaves the (potentially large) summary and retained
    // prefix cacheable and is never mistaken for a persisted human instruction.
    if (
      latest?.details?.compactor === "blackhole" &&
      (latest.details.version === 1 || latest.details.handoff) &&
      typeof latest.summary === "string" &&
      firstResponsePending(branchEntries, latest) &&
      event.messages.some(
        (m: any) => m.role === "compactionSummary" && m.summary === latest.summary,
      )
    ) {
      projected = [
        ...projected,
        {
          role: "custom",
          customType: "blackhole-resume",
          display: false,
          content: RESUME_NOTE,
          timestamp: Date.parse(latest.timestamp) || 0,
        },
      ];
    }
    return projected === event.messages ? undefined : { messages: projected };
  };
  pi.on("context_with_system", project);
  pi.on("context", project);
}
