import type { NormalizedBlock, NestedToolCalls } from "../types.js";

export type ToolCall = Extract<NormalizedBlock, { kind: "tool_call" }>;
export type ToolResult = Extract<NormalizedBlock, { kind: "tool_result" }>;

/** Prefer Pi's specific tool ID. Older imported sessions may use a
 * provider spelling instead of id (call) or toolCallId (result). */
export function toolIdentity(data: object): string | undefined {
  const fields = data as Record<string, unknown>;
  for (const key of ["toolCallId", "tool_call_id", "tool_use_id", "id"]) {
    const value = fields[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

/** Pi 1.10 records bounded metadata, not transcript entries or nested output.
 * Older SDKs have no nestedCalls type. Ignore malformed imported records. */
export function nestedToolCalls(message: object): NestedToolCalls | undefined {
  const nested = "nestedCalls" in message ? message.nestedCalls : undefined;
  if (!nested || typeof nested !== "object" || !("calls" in nested) || !Array.isArray(nested.calls))
    return;
  const calls = nested.calls.filter(
    (call: unknown): call is NestedToolCalls["calls"][number] =>
      !!call &&
      typeof call === "object" &&
      "name" in call &&
      typeof call.name === "string" &&
      "id" in call &&
      typeof call.id === "string" &&
      "status" in call &&
      (call.status === "ok" || call.status === "error" || call.status === "unfinished") &&
      (!("arguments" in call) ||
        (call.arguments != null &&
          typeof call.arguments === "object" &&
          !Array.isArray(call.arguments))) &&
      (!("error" in call) || typeof call.error === "string"),
  );
  return {
    calls,
    complete:
      "complete" in nested && nested.complete === true && calls.length === nested.calls.length,
  };
}

/** Join by identity, not distance, position or most recent tool name. For
 * ID-less history require exactly one call and result of that name in a
 * call batch. Never guess across a turn or pair an ID with a missing ID. */
export function pairToolCalls(blocks: readonly NormalizedBlock[]) {
  const byCall = new Map<ToolCall, ToolResult>();
  const byResult = new Map<ToolResult, ToolCall>();
  const pending = new Map<string, ToolCall | null>();
  const matched = new Map<string, ToolResult>();
  const legacy = new Map<string, ToolCall | null>();
  const results = new Map<string, ToolResult | null>();
  const pair = (call: ToolCall, result: ToolResult) => {
    byCall.set(call, result);
    byResult.set(result, call);
  };
  const finishLegacy = () => {
    for (const [name, result] of results) {
      const call = legacy.get(name);
      if (call && result) pair(call, result);
    }
    legacy.clear();
    results.clear();
  };
  for (const block of blocks) {
    if (block.kind !== "tool_call" && block.kind !== "tool_result") {
      finishLegacy();
      if (block.kind === "user") {
        pending.clear();
        matched.clear();
      }
      continue;
    }
    const { toolCallId: id, name } = block;
    if (block.kind === "tool_call") {
      if (results.size) finishLegacy();
      // A same-name sibling with only one ID present also makes the
      // legacy fallback ambiguous. Only trust explicit matches then.
      legacy.set(name, id || legacy.has(name) ? null : block);
      if (id) {
        matched.delete(id);
        pending.set(id, pending.has(id) ? null : block);
      }
    } else if (id) {
      results.set(name, null);
      const call = pending.get(id);
      pending.delete(id);
      const previous = matched.get(id);
      if (previous) {
        // Conflicting duplicate terminal records: don't pick a winner.
        const original = byResult.get(previous);
        if (original) byCall.delete(original);
        byResult.delete(previous);
      } else if (call && call.name === name) {
        pair(call, block);
        matched.set(id, block);
      }
    } else {
      results.set(name, results.has(name) ? null : block);
    }
  }
  finishLegacy();
  return { byCall, byResult };
}
