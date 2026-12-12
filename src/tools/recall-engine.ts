import { history } from "./recall-history.js";
import { renderMessage } from "../core/render-entries.js";
import { buildIndexMap, formatEntryIndexAnnotation } from "../om/reverse-recall.js";
import { clip } from "../core/content";
import { searchEntriesDetailed, getFileIndicators, getTouchedFiles } from "../core/search-entries";
import type { RenderedEntry } from "../core/render-entries";
import type { SearchHit } from "../core/search-entries";
import { formatRecallEntry, formatTouchedOutput } from "../core/format-recall";
import {
  capRecallBlocks,
  capDrillDownText,
  expandAllocation,
  type CapRecallBlocksInput,
} from "../core/recall-budget";

import { normalizeRecallScope, normalizeRecallMode } from "../core/recall-scope";
import { parseDrillDown, expandEntryFileDetailed } from "../core/drill-down.js";
const DEFAULT_RECENT = 25;
const PAGE_SIZE = 5;

export const invalidExpandIndices = (requested: number[], available: Set<number>): number[] =>
  requested.filter((i) => !Number.isInteger(i) || !available.has(i));

/**
 * Clip a fully-rendered expanded entry to its per-entry budget share. Adds a
 * continuation marker pointing at #N:text (message body) / #N:path (file
 * content) drill-downs, which page the stored payload in full.
 */
export const clipExpandedEntry = (e: RenderedEntry, alloc: number): RenderedEntry => {
  if (alloc <= 0 || e.summary.length <= alloc) return e;
  const body = clip(e.summary, alloc);
  return {
    ...e,
    summary: `${body}\n… [entry #${e.index} truncated — use recall #${e.index}:text:full for the full body, #${e.index}:path:full for tool file content]`,
  };
};

/**
 * Merge expanded (full-content) entries into search results.
 * Overlapping entries get their summary replaced with full content.
 * Non-overlapping expanded entries are appended. Preserve transcript order.
 */
export function mergeExpandedIntoSearchResults(
  searchResults: SearchHit[],
  expandedEntries: RenderedEntry[],
  transcript?: RenderedEntry[],
): SearchHit[] {
  if (expandedEntries.length === 0) return searchResults;

  const expandedByIndex = new Map(expandedEntries.map((e) => [e.index, e]));

  // Replace truncated summaries with full content for expanded indices
  const merged = searchResults.map((r) => {
    const full = expandedByIndex.get(r.index);
    return full ? { ...r, summary: full.summary } : r;
  });

  // Append expand-only entries not already in search results
  for (const fe of expandedEntries) {
    if (!merged.some((r) => r.index === fe.index)) {
      merged.push(fe as SearchHit);
    }
  }

  // Fork-local numbers identify messages but are not chronological offsets.
  const order = transcript && new Map(transcript.map((entry, i) => [entry.index, i]));
  merged.sort((a, b) => (order?.get(a.index) ?? a.index) - (order?.get(b.index) ?? b.index));
  return merged;
}

export interface RecallRequest {
  sessionFile: string;
  sessionId?: string;
  relatedIds?: Set<string>;
  lineageEntryIds?: Set<string>;
  params: { query?: string; expand?: number[]; page?: number; scope?: string; mode?: string };
  maxChars: number;
  sourceIds?: string[];
}
export type Reply = string | { blocks: CapRecallBlocksInput; ids: string[] };

// Discard the whole over-budget suffix before structured clone. Related
// observations may cite even omitted entries: intersect with the live ledger,
// not just the printed prefix. Their rendered references include every ID.
function withRelated(
  blocks: CapRecallBlocksInput,
  entries: RenderedEntry[],
  relatedIds?: Set<string>,
): Reply {
  const ids = [...new Set(entries.map((e) => e.id).filter((id) => id && relatedIds?.has(id)))];
  const capped = capRecallBlocks(blocks);
  if (!ids.length) return capped.text;
  if (blocks.budget > 0) {
    blocks.totalEntries = capped.totalEntries;
    blocks.entryBlocks.length = capped.totalEntries - capped.omittedEntries;
    const refs = ids.join(", ");
    const tailBlocks = [...(blocks.tailBlocks ?? []), refs];
    const minimum = [...blocks.entryBlocks, ...tailBlocks].reduce(
      (n, b) => n + b.length,
      blocks.header.length,
    );
    // Even the bare references cannot fit beside the kept entries. Applying
    // the same cap to this lower bound gives the exact omission note.
    if (minimum > blocks.budget) return capRecallBlocks({ ...blocks, tailBlocks }).text;
  }
  return { blocks, ids };
}

export function runRecall(request: RecallRequest): Reply {
  const { sessionFile, params, lineageEntryIds, maxChars, sourceIds, relatedIds } = request;
  if (sourceIds) {
    const { rendered } = history(request, new Set(sourceIds));
    return formatEntryIndexAnnotation(sourceIds, buildIndexMap(rendered));
  }
  const q = params.query?.trim();
  const parsed = q && parseDrillDown(q);
  if (parsed) {
    const selected = history(request, lineageEntryIds, new Set([parsed.index]));
    if (lineageEntryIds && !selected.rendered.length)
      return `Cannot expand indices outside active lineage: ${parsed.index}. Use scope:'all' to reach other branches.`;
    const expanded = expandEntryFileDetailed(
      sessionFile,
      parsed.index,
      parsed.pathPattern,
      parsed.full,
      parsed.offset,
      parsed.limit,
      selected,
    );
    return capDrillDownText({
      ...expanded,
      index: parsed.index,
      pathPattern: parsed.pathPattern,
      maxChars,
    });
  }
  const scope = normalizeRecallScope(params.scope);
  const mode = normalizeRecallMode(params.mode);
  const expandSet = new Set(params.expand ?? []);
  const hasExpand = expandSet.size > 0;
  const {
    rendered: msgs,
    rawMessages,
    lengths,
  } = history(
    request,
    lineageEntryIds,
    hasExpand && !params.query && mode !== "touched" ? expandSet : undefined,
  );
  if (mode === "touched")
    return formatTouchedOutput(
      getTouchedFiles(rawMessages, msgs),
      params.page,
      undefined,
      maxChars,
    );
  let expandedFullEntries: RenderedEntry[] | undefined;
  if (hasExpand) {
    const requested = [...expandSet];
    const byIndex = new Map(msgs.map((m, i) => [m.index, i]));
    const invalid = invalidExpandIndices(requested, new Set(byIndex.keys()));
    if (invalid.length)
      return `Cannot expand indices outside ${scope === "all" ? "session history" : "active lineage"}: ${invalid.join(", ")}`;
    expandedFullEntries = requested.map((index) => {
      const pos = byIndex.get(index);
      if (pos === undefined) throw new Error("Missing expansion index");
      return renderMessage(rawMessages[pos], index, msgs[pos].id, true);
    });
    // Per-entry budget share: 12 huge entries each get ~budget/12 (never
    // verbatim unbounded); each carries a continuation marker to the
    // full payload via #N:text / #N:path drill-down.
    if (expandedFullEntries.length > 0 && maxChars > 0) {
      const alloc = expandAllocation(expandedFullEntries.length, maxChars);
      expandedFullEntries = expandedFullEntries.map((e) => clipExpandedEntry(e, alloc));
    }

    // Expand-only path (no query): return expanded entries immediately
    if (!params.query) {
      const entriesHeader =
        (scope === "all" ? "Scope: all\n\n" : "") +
        `Session history (${expandedFullEntries.length} entries):`;
      const entryBlocks = expandedFullEntries.map((e) => formatRecallEntry(e as SearchHit));

      return withRelated(
        {
          header: entriesHeader,
          entryBlocks,
          budget: maxChars,
          continuation:
            "Use expand:[N] individually, or #N:text / #N:path to page a specific entry",
        },
        expandedFullEntries,
        relatedIds,
      );
    }
  }
  const searchResult = params.query?.trim()
    ? searchEntriesDetailed(msgs, rawMessages, params.query, undefined, mode, lengths)
    : undefined;
  let allResults: SearchHit[] = searchResult
    ? searchResult.hits
    : msgs.slice(-DEFAULT_RECENT).map((entry, i) => {
        const msgIndex = Math.max(0, msgs.length - DEFAULT_RECENT) + i;
        const msg = rawMessages[msgIndex];
        if (msg) {
          const indicators = getFileIndicators(msg);
          if (indicators.length > 0) {
            return { ...entry, fileMatches: indicators };
          }
        }
        return entry;
      });

  // Merge expanded entries into full result set BEFORE pagination
  // so pagination counts and positioning stay consistent
  let appendedExpandCount = 0;
  if (expandedFullEntries) {
    // Track expand-only entries that don't match the query so the header can distinguish them
    const existingIndices = new Set(allResults.map((r) => r.index));
    appendedExpandCount = expandedFullEntries.filter((fe) => !existingIndices.has(fe.index)).length;
    allResults = mergeExpandedIntoSearchResults(allResults, expandedFullEntries, msgs);
  }

  if (params.query?.trim()) {
    const page = Math.max(1, params.page ?? 1);
    const truncationNote = searchResult?.truncated
      ? ` — showing ${searchResult.hits.length} of ${searchResult.totalBeforeCap} matches, refine your query for more precise results`
      : "";
    const totalPages = Math.ceil(allResults.length / PAGE_SIZE);
    if (allResults.length > 0 && page > totalPages) {
      return `Page ${page} is outside the available range 1-${totalPages} (${allResults.length} matches${scope === "all" ? " (scope: all)" : ""}${truncationNote}). Use a page between 1 and ${totalPages}.`;
    }
    const start = (page - 1) * PAGE_SIZE;
    const pageResults: SearchHit[] = allResults.slice(start, start + PAGE_SIZE);
    if (pageResults.length === 0) {
      return `No matches for "${params.query}" in session history.`;
    }
    const scopeSuffix = scope === "all" ? " (scope: all)" : "";
    const matchCount = allResults.length - appendedExpandCount;
    const header =
      totalPages > 1
        ? `Page ${page}/${totalPages} (${matchCount} matches${appendedExpandCount > 0 ? ` + ${appendedExpandCount} expanded` : ""}${scopeSuffix}${truncationNote})`
        : `${matchCount} matches${appendedExpandCount > 0 ? ` (+ ${appendedExpandCount} expanded)` : ""}${scopeSuffix}${truncationNote}`;
    const footer =
      page < totalPages
        ? `\n--- Use page:${page + 1}${scope === "all" ? " with scope:'all'" : ""} for more results ---`
        : "";

    const pageHeader = `${header} for "${params.query}":`;
    const entryBlocks = pageResults.map((e) => formatRecallEntry(e, params.query));
    const footerBlock = footer ? [footer.replace(/^\n--- /, "--- ").trim()] : [];

    return withRelated(
      {
        header: pageHeader,
        entryBlocks,
        tailBlocks: footerBlock,
        budget: maxChars,
        continuation: page < totalPages ? `Use page:${page + 1} for more results` : "",
      },
      pageResults,
      relatedIds,
    );
  }
  // No query: show recent entries (expand already merged above)
  const recentHeader =
    (scope === "all" ? "Scope: all\n\n" : "") + `Session history (${allResults.length} entries):`;
  const recentBlocks = allResults.map((e) => formatRecallEntry(e));
  const cappedRecent = capRecallBlocks({
    header: recentHeader,
    entryBlocks: recentBlocks,
    budget: maxChars,
    continuation: "Refine the query or use expand:[N] for specific entries",
  });
  return cappedRecent.text;
}
