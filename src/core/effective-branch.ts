import {
  isObservationsRecordedEntry,
  isObservationsUnanchoredEntry,
  isReflectionsRecordedEntry,
  type Entry,
} from "../om/ledger/types.js";

/** Pi 1.10's branch-local context edits, also for the observer's historical
 * backlog. buildSessionProjection is absent on older hosts and, by design,
 * excludes unobserved sources retired by a previous compaction. Preserve raw
 * positions and IDs (even a now-omitted firstKeptEntryId), not their content.
 * Nothing here mutates the transcript or changes what recall can recover. */
export function effectiveBranch(entries: Entry[], { projectLedger = true } = {}): Entry[] {
  const edits = new Map<string, { index: number; replacement: unknown }>();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (
      entry.type === "context_edit" &&
      "targetId" in entry &&
      typeof entry.targetId === "string" &&
      "replacement" in entry
    ) {
      edits.set(entry.targetId, { index, replacement: entry.replacement });
    }
  }
  if (!edits.size) return entries;
  // Ledger records are append-only too. Do not feed stale facts back to
  // the observer or inject them into the summary via a supporting reflection.
  // New observations of replacement content and unaffected siblings are valid.
  const staleIds = new Set<string>();
  return entries.map((entry, index) => {
    if (entry.type === "custom") {
      if (!projectLedger) return entry;
      if (isObservationsRecordedEntry(entry) || isObservationsUnanchoredEntry(entry)) {
        const observations = entry.data.observations.filter((obs) => {
          const stale = obs.sourceEntryIds.some((id) => {
            const edit = edits.get(id);
            return edit && (edit.index > index || edit.replacement === null);
          });
          if (stale) staleIds.add(obs.id);
          else staleIds.delete(obs.id);
          return !stale;
        });
        if (observations.length !== entry.data.observations.length)
          return { ...entry, data: { ...entry.data, observations } };
      } else if (staleIds.size && isReflectionsRecordedEntry(entry)) {
        const reflections = entry.data.reflections.filter(
          (ref) => !ref.supportingObservationIds.some((id) => staleIds.has(id)),
        );
        if (reflections.length !== entry.data.reflections.length)
          return { ...entry, data: { ...entry.data, reflections } };
      }
      return entry;
    }
    const edit = edits.get(entry.id)?.replacement;
    if (edit === undefined || (entry.type !== "message" && entry.type !== "custom_message"))
      return entry;
    if (edit === null) return { ...entry, type: "omitted", message: undefined, content: undefined };
    if (typeof edit !== "object" || !("content" in edit)) return entry;
    const content = edit.content;
    if (entry.type === "custom_message") return { ...entry, content };
    const message = entry.message;
    if (!message || typeof message !== "object" || !("role" in message)) return entry;
    const requiresBlocks = message.role === "assistant" || message.role === "toolResult";
    if (!requiresBlocks && message.role !== "custom" && message.role !== "user") return entry;
    return {
      ...entry,
      message: {
        ...message,
        content:
          requiresBlocks && typeof content === "string"
            ? [{ type: "text", text: content }]
            : content,
      },
    };
  });
}

/** Pi performs final-attempt recovery *after* turn_end and agent_end. Do not
 * freeze that attempt into a summary or dispatch it to the observer first. */
export function mayRecover(message: unknown): boolean {
  return (
    !!message &&
    typeof message === "object" &&
    "stopReason" in message &&
    (message.stopReason === "error" ||
      message.stopReason === "length" ||
      message.stopReason === "aborted")
  );
}
