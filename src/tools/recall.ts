/**
 * Unified recall tool — handles #N transcript indices, 12-char hex om memory ids,
 * and free-text search (BM25 + regex).
 *
 * Created by pi-vcc-om. Replaces pi-vcc's vcc_recall and OM's standalone recall-observation.
 */
import { Type, type TUnsafe } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runAsync, closeIfIdle } from "./recall-client.js";
import { capRecallBlocks, DEFAULT_RECALL_RESPONSE_MAX_CHARS } from "../core/recall-budget.js";
import { getActiveLineageEntryIds } from "../core/lineage.js";
import { normalizeRecallScope } from "../core/recall-scope.js";
export {
  invalidExpandIndices,
  clipExpandedEntry,
  mergeExpandedIntoSearchResults,
} from "./recall-engine.js";
import { createMemoryLookup, indexLedger, type Entry } from "../om/ledger/recall.js";
import { renderRecallSourceEntry } from "../om/serialize.js";
import {
  findObservationsForEntryIds,
  findReflectionsForEntryIds,
  formatRelatedObservations,
  clipBody,
} from "../om/reverse-recall.js";

// pi-ai's StringEnum returns a pi-schema-branded type that TypeBox's Static
// cannot read, so tool params lose their literal unions. Keep the same
// Google-safe `{ type: "string", enum }` wire shape but carry the union type.
const stringEnumSchema = <T extends readonly string[]>(
  values: T,
  options?: { description?: string },
): TUnsafe<T[number]> => Type.Unsafe<T[number]>({ type: "string", enum: values, ...options });

// ── Observational-memory recall logic ─────────────────────────────────────

const MEMORY_ID_PATTERN = /^[a-f0-9]{12}$/;
const VCC_ENTRY_PATTERN = /^#(\d+)$/;

async function omRecall(
  memoryId: string,
  session: { sessionFile: string; sessionId?: string },
  lookup: ReturnType<typeof createMemoryLookup>,
  signal: AbortSignal,
  maxChars = DEFAULT_RECALL_RESPONSE_MAX_CHARS,
) {
  if (!MEMORY_ID_PATTERN.test(memoryId)) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Memory id must be 12 lowercase hex characters. Received: ${memoryId}`,
        },
      ],
      details: undefined,
    };
  }
  const result = lookup(memoryId);
  if (result.status === "not_found") {
    return {
      content: [
        {
          type: "text" as const,
          text: `No observation or reflection with id ${memoryId} was found on the current branch.`,
        },
      ],
      details: undefined,
    };
  }

  const header: string[] = [];
  if (result.collision) header.push(`ID ${result.memoryId} matched multiple items.`);

  const entryBlocks: string[] = [];
  for (const ref of result.reflections) {
    entryBlocks.push(
      `[${ref.reflection.id}] ${clipBody(ref.reflection.content, ref.reflection.id)}`,
    );
  }
  for (const obs of result.observations) {
    const dropped = obs.status === "dropped" ? " [dropped]" : "";
    entryBlocks.push(
      `[${obs.observation.id}]${dropped} ${obs.observation.timestamp} [${obs.observation.relevance}] ${clipBody(obs.observation.content, obs.observation.id)}`,
    );
  }

  let sourcesBlock = "";
  if (result.sourceEntries.length > 0) {
    // The entire sources tail is either included or omitted. Stop reading
    // live payloads once it cannot fit, and skip indexing in that case.
    let body = "";
    for (const entry of result.sourceEntries) {
      const block = renderRecallSourceEntry(entry);
      if (!block?.trim()) continue;
      body += (body ? "\n\n" : "") + block;
      if (maxChars > 0 && body.length > maxChars) break;
    }
    const src: string[] = ["Sources:"];
    try {
      if (maxChars <= 0 || body.length <= maxChars) {
        const indexAnnotation = await runAsync(
          {
            ...session,
            params: {},
            maxChars,
            sourceIds: result.observations.flatMap((o) => o.sourceEntryIds),
          },
          signal,
        );
        if (typeof indexAnnotation === "string" && indexAnnotation) src.push(indexAnnotation);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (session.sessionId !== undefined) throw error;
      /* index mapping is best effort on legacy hosts without session IDs */
    }
    signal.throwIfAborted();
    src.push(body);
    sourcesBlock = src.join("\n\n");
  }

  if (entryBlocks.length === 0 && !sourcesBlock && header.length === 0) {
    return {
      content: [
        { type: "text" as const, text: `Memory ${memoryId} found, but no evidence rendered.` },
      ],
      details: undefined,
    };
  }

  const capped = capRecallBlocks({
    header: header.join(" "),
    entryBlocks,
    tailBlocks: sourcesBlock ? [sourcesBlock] : undefined,
    budget: maxChars,
    continuation: "Full bodies stay stored — page the underlying entries via the #N source indices",
  });

  return { content: [{ type: "text" as const, text: capped.text }], details: undefined };
}

function captureBranch(manager: ExtensionContext["sessionManager"]) {
  let entries: Entry[] = [];
  try {
    entries = manager.getBranch() ?? [];
  } catch {
    /* defensive fallback below */
  }
  const lineageEntryIds = getActiveLineageEntryIds({
    getBranch: () => entries,
    getEntries: () => manager.getEntries(),
  });
  const ledger = entries.filter((entry) => entry.type === "custom");
  const index = indexLedger(ledger);
  const { observations } = index;
  const relatedIds = observations.length
    ? new Set(observations.flatMap((o) => o.observation.sourceEntryIds))
    : undefined;
  return { lookup: createMemoryLookup(entries, index), ledger, lineageEntryIds, relatedIds };
}

// ── Unified recall tool ──────────────────────────────────────────────────

export function registerRecallTool(
  pi: ExtensionAPI,
  omRuntime?: { config?: { recallResponseMaxChars?: number } },
): void {
  // Resolved per call (not once at registration): omRuntime.config is a live
  // reference reloaded from disk (Runtime.reloadConfig), so a settings-UI edit
  // applies without /reload. A registration-time snapshot would go stale.
  const resolveMaxChars = () =>
    omRuntime?.config?.recallResponseMaxChars ?? DEFAULT_RECALL_RESPONSE_MAX_CHARS;

  const lifetime = new AbortController();
  let used = false;
  // Pi's tree nodes are immutable. Reuse a single dispatch snapshot for a
  // single event-loop turn, bound to the exact leaf object, session and file.
  let burst:
    | {
        leaf: object;
        sessionId: string;
        sessionFile: string;
        branch: ReturnType<typeof captureBranch>;
      }
    | undefined;
  pi.on?.("session_shutdown", async () => {
    lifetime.abort();
    if (used) await closeIfIdle();
  });
  pi.registerTool({
    name: "recall",
    label: "Recall",
    description:
      "Search session history and earlier lines omitted, file write/edit content by text/regex. " +
      "Expand entries (#N), drill-down file content (#N:path) or message text (#N:text) with paging, or aggregate touched files (mode:touched). " +
      "Responses are capped at a character budget; #N:text / #N:path page the full stored payload.",
    promptSnippet:
      "Search session history + file write/edit content by text/regex. #N expand, #N:path / #N:text drill-down with optional :offset:limit or :full, mode:file/touched.",
    promptGuidelines: [
      "Use recall — literal text/regex search across session history and file write/edit content. #N expands an entry; #N:path with optional :offset:limit or :full drills down into file content; #N:text pages a message body; 12-char hex ids recover observation/reflection sources. mode:file for file-content-only, mode:touched for aggregated files-by-path. scope:'all' to search the full session. If no results, try fewer terms or a regex pattern.",
      "Use recall — when a drill-down path matches multiple files, options are listed. Narrow with a more specific path substring. Only full-file writes are indexed for text search (edit diffs are not).",
    ],
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({
          description:
            "Text/regex search; #N expands entry; #N:path drills file (#N:file auto-selects); #N:text pages a message body; #N:path:full all lines; #N:path:offset:limit range; 12-char hex for observations. Only full-file writes indexed.",
        }),
      ),
      expand: Type.Optional(
        Type.Array(Type.Number(), {
          description:
            "Entry indices to return full untruncated content for. Standalone or with query.",
        }),
      ),
      page: Type.Optional(
        Type.Number({
          description: "Page number (1-based) for paginated results. Default: 1.",
        }),
      ),
      scope: Type.Optional(
        stringEnumSchema(["lineage", "all"] as const, {
          description: "Search scope. lineage = active lineage (default), all = entire session.",
        }),
      ),
      mode: Type.Optional(
        stringEnumSchema(["hybrid", "file", "touched"] as const, {
          description:
            "What content to search. hybrid (default) = all session content. file = file content only. touched = files-by-path summary with entry indices.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const signal = _signal ? AbortSignal.any([_signal, lifetime.signal]) : lifetime.signal;
      signal.throwIfAborted();
      const maxChars = resolveMaxChars();
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        return {
          content: [{ type: "text" as const, text: "No session file available." }],
          details: undefined,
        };
      }

      used = true;
      const sessionId = ctx.sessionManager.getSessionId?.();
      const leaf = ctx.sessionManager.getLeafEntry?.();
      const session = { sessionFile, sessionId };
      let branch;
      if (
        burst &&
        burst.leaf === leaf &&
        burst.sessionId === sessionId &&
        burst.sessionFile === sessionFile
      )
        branch = burst.branch;
      else {
        branch = captureBranch(ctx.sessionManager);
        if (leaf && sessionId) {
          burst = { leaf, sessionId, sessionFile, branch };
          setImmediate(() => {
            burst = undefined;
          });
        }
      }
      const q = params.query?.trim();
      if (q && MEMORY_ID_PATTERN.test(q))
        return omRecall(q, session, branch.lookup, signal, maxChars);
      // Preserve bare #N's existing lineage-only expansion semantics.
      const match = q?.match(VCC_ENTRY_PATTERN);
      const input = match ? { expand: [Number(match[1])] } : params;
      // Keep live observations (including unsaved entries) on this side of
      // the boundary. Never structured-clone the branch or its payloads.
      const lineageEntryIds =
        normalizeRecallScope(input.scope) === "lineage" ? branch.lineageEntryIds : undefined;
      const result = await runAsync(
        { ...session, params: input, maxChars, lineageEntryIds, relatedIds: branch.relatedIds },
        signal,
      );
      signal.throwIfAborted();
      let text: string;
      if (typeof result === "string") text = result;
      else {
        const { blocks, ids } = result;
        if (ids.length) {
          try {
            const obs = findObservationsForEntryIds(branch.ledger, ids);
            const refs = findReflectionsForEntryIds(branch.ledger, ids);
            if (obs.length || refs.length)
              (blocks.tailBlocks ??= []).push(formatRelatedObservations(obs, refs));
          } catch {
            /* malformed or unavailable ledger */
          }
        }
        text = capRecallBlocks(blocks).text;
      }
      return { content: [{ type: "text" as const, text }], details: undefined };
    },
  });
}
