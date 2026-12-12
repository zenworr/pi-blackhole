/** Compile fresh evidence once. Store bounded records alongside the rendered
 * summary so the next cut needn't treat pasted text as section syntax. */
import type { Message } from "@earendil-works/pi-ai";
import type { FileOps } from "../types";
import { normalize } from "./normalize";
import { filterNoise } from "./filter-noise";
import { buildSections, fileWindow, renderFiles, type Files } from "./build-sections";
import { userSources } from "./user-sources.js";
import type { SectionData } from "../sections.js";
import { MAX_GOALS, fitQuotes } from "../extract/goals";
import { selectOutcomes } from "../extract/outcomes.js";
import { MAX_DECISIONS } from "../extract/user-decisions";
import { formatSummary, capBrief, RECALL_NOTE, wrapLongLines } from "./format";

export interface CompileInput {
  messages: Message[];
  previousSummary?: string;
  previousState?: unknown;
  fileOps?: FileOps;
  /**
   * Raw (pre-convertToLlm) session messages for file-touch attribution.
   * Falls back to `messages` when omitted. bashExecution messages only exist
   * in the raw form, so passing these preserves bash mutation tracking.
   */
  touchMessages?: Message[];
  /** Working directory — merges relative/absolute file references. */
  cwd?: string;
  /** Git working-tree tags for fresh-window annotations (abs path → tag). */
  gitTags?: Map<string, string>;
  /**
   * Session-global `#N` index per message position (see
   * src/core/global-indices.ts). Parallel to `messages`; a missing entry
   * renders as no ref (fail-closed). Omitted entirely → legacy positional.
   */
  sourceIndices?: Array<number | undefined>;
}

const HEADER_NAMES = [
  "Recent user messages",
  "Earlier reports (not current status)",
  "Tool results (historical)",
  "Earlier preference quotes",
  "Earlier summary (unverified)",
  "Session Goal",
  "Files And Changes",
  "Commits",
  "Outstanding Context",
  "User Preferences",
  "User Decisions",
];

const SEPARATOR = "\n\n---\n\n";

/** True when the summary starts with a VCC header block. */
const startsWithHeader = (text: string): boolean =>
  HEADER_NAMES.some((header) => text.trimStart().startsWith(`[${header}]`));

/**
 * Join wrapped continuation lines back into their bullet item.
 *
 * formatSummary() wraps long lines at 120 chars with a space continuation
 * indent; both the fresh output and stored previous summaries reach the merge
 * below in that wrapped form. A wrapped "- Modified: a,\n  b,\n  c" bullet
 * spans several physical lines of which only the first starts with the
 * "- <Category>: " prefix — without rejoining, the merge silently keeps only
 * the entries on the first line and drops the rest.
 * Continuation lines start with spaces while bullets, headers and blank
 * separator lines never do, so joining "\n + non-space" with a single space
 * only ever rejoins wrapped content.
 */
const joinWrappedLines = (text: string): string => text.replace(/\n +(?=\S)/g, " ");

/** Extract a named section from summary text.
 *
 * The header must start at a line boundary — inline mentions such as
 * "`[Files And Changes]`" inside a hand-written pi-native summary must not
 * match, otherwise the "previous section" becomes a giant blob from the
 * mention to the end of the text and the merge drops almost everything.
 */
const sectionOf = (text: string, header: string): string => {
  // Escape the header name for regex safety
  const openEscaped = header.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const open = text.match(new RegExp(`(?:^|\\n)\\[${openEscaped}\\]`));
  if (!open || open.index === undefined) return "";
  const start = open.index + (open[0].startsWith("\n") ? 1 : 0);
  const after = joinWrappedLines(text.slice(start));
  // Find next section header (must start at line boundary to avoid matching in content)
  const nextSection = HEADER_NAMES.filter((h) => h !== header)
    .map((h) => {
      // Escape the header name for regex safety
      const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?:^|\\n)\\[${escaped}\\]`);
      const m = after.match(re);
      if (!m) return -1;
      // m.index points to \n (or 0); advance past it to the [
      return m.index! + (m[0].startsWith("\n") ? 1 : 0);
    })
    .filter((n) => n >= 0);
  const nextSep = after.indexOf("\n\n---\n\n");
  const candidates = [...nextSection, ...(nextSep > 0 ? [nextSep] : [])].sort((a, b) => a - b);
  const end = candidates[0];
  return (end ? after.slice(0, end) : after).trim();
};

/** Extract a header section WITHOUT rejoining continuation lines — preserves
 *  multi-line list format for Files And Changes merge. */
export const extractSection = (text: string, header: string): string => {
  const openEscaped = header.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const open = text.match(new RegExp(`(?:^|\\n)\\[${openEscaped}\\]`));
  if (!open || open.index === undefined) return "";
  // Start after the header line (skip "[Header]\n")
  // open.index points to the start of the match (either 0 or at a \n).
  // The header line ends at the first \n after the closing ].
  const headerStart = open.index + (open[0].startsWith("\n") ? 1 : 0); // position of [
  const headerEnd = text.indexOf("\n", headerStart); // \n after ]
  const start = headerEnd >= 0 ? headerEnd + 1 : text.length;
  const after = text.slice(start); // NO joinWrappedLines
  const nextSection = HEADER_NAMES.filter((h) => h !== header)
    .map((h) => {
      const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?:^|\\n)\\[${escaped}\\]`);
      const m = after.match(re);
      if (!m) return -1;
      return m.index! + (m[0].startsWith("\n") ? 1 : 0);
    })
    .filter((n) => n >= 0);
  const nextSep = after.indexOf(SEPARATOR);
  const candidates = [...nextSection, ...(nextSep > 0 ? [nextSep] : [])].sort((a, b) => a - b);
  const end = candidates[0];
  return (end ? after.slice(0, end) : after).trim();
};

/** Extract the brief transcript part (everything after ---) */
const briefOf = (text: string): string => {
  // A headerless summary is transcript-only: formatSummary() only inserts the
  // separator when there is a header block before the brief. Treating the
  // absent separator as "no brief" dropped the whole transcript on the next
  // merge (issue #216).
  if (!startsWithHeader(text)) return text.trim();
  const idx = text.indexOf(SEPARATOR);
  if (idx < 0) return "";
  return text.slice(idx + SEPARATOR.length).trim();
};

/** Do not carry yesterday's working-tree status into the next snapshot. */
const GIT_TAG_SUFFIX_RE =
  /\s+\((?:staged|unstaged|new|renamed|deleted|conflicted|staged,unstaged)\)\s*$/;

/** Older lists can have multiple paths per line, and commas in git tags. */
const addEntries = (
  merged: Record<string, Map<string, string>>,
  cat: string,
  rest: string,
): void => {
  const text = rest.replace(/\s*\(\+\d+ more\)\s*$/, "");
  if (!text.trim()) return;
  const parts = text.split(/,(?![^()]*\))/);
  for (const p of parts) {
    const trimmed = p.trim();
    if (!trimmed) continue;
    const key = trimmed.replace(GIT_TAG_SUFFIX_RE, "");
    const map = merged[cat];
    if (!map.has(key)) map.set(key, key);
  }
};

/** Last top-level comma ends the text (only whitespace after it). */
const endsWithTopLevelComma = (s: string): boolean => {
  let lastComma = -1;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) lastComma = i;
  }
  return lastComma >= 0 && s.slice(lastComma + 1).trim().length === 0;
};

/**
 * Append the next physical line to the pending fragment.
 *
 * A line that was hard-broken mid-token (overlong single-token path —
 * wrapTextWithAnsi splits without consuming a space) must be joined with NO
 * space, or the reconstructed path is corrupted. A space-broken continuation
 * (word wrap between entries/tags, e.g. a `(+N more)` tail) needs the space
 * back. A fragment without whitespace is a mid-token tail; a partial `(+N`
 * suffix is a space-broken token — joined with a space so the more-suffix
 * regex still matches.
 */
const appendFragment = (fragment: string, next: string): string => {
  if (fragment.length === 0) return next;
  if (/\s/.test(fragment) || /\(\+?\d*$/.test(fragment)) return `${fragment} ${next}`;
  return fragment + next;
};

function legacyFiles(prev: string): Files {
  const categories = ["Modified", "Created", "Read"] as const;
  const merged: Record<string, Map<string, string>> = {};
  for (const cat of categories) merged[cat] = new Map();

  // Preserved totals: a capped section's omitted entries are unparsable, so
  // the rendered count must never shrink below the largest total seen in any
  // header (`- Modified (26):`) or `(+N more)` tail across prev and fresh.
  const totals: Record<string, number> = {};
  const bumpTotal = (cat: string, n: number): void => {
    if (Number.isFinite(n) && n > (totals[cat] ?? 0)) totals[cat] = n;
  };

  // Parse both shapes:
  // - new: "- Modified (12):" header, one path per continuation line
  //   (entries carry trailing commas, so a hard-wrapped path's physical
  //   fragments reassemble into the single logical entry they came from)
  // - legacy: "- Modified: a, b (staged), c (+N more)" comma-joined
  const headerRe = /^- (Modified|Created|Read)( \(\d+\))?:(.*)$/;
  const moreRe = /^\(\+\d+ more\)$/;
  {
    const text = prev;
    let current: string | null = null;
    let fragment = "";
    let listed = 0;
    const flush = (): void => {
      if (current === null || !fragment.trim()) {
        fragment = "";
        return;
      }
      const more = fragment.match(/\(\+(\d+) more\)\s*$/);
      const body = more ? fragment.slice(0, more.index) : fragment;
      const parts = body.split(/,(?![^()]*\))/).filter((p) => p.trim());
      listed += parts.length;
      if (more) bumpTotal(current, parts.length + Number(more[1]));
      addEntries(merged, current, fragment);
      fragment = "";
    };
    for (const line of text.split("\n")) {
      const header = line.match(headerRe);
      if (header) {
        flush();
        current = header[1];
        if (header[2]) bumpTotal(current, Number.parseInt(header[2].replace(/\D/g, ""), 10));
        fragment = header[3];
        if (endsWithTopLevelComma(fragment)) flush();
        continue;
      }
      if (current === null) continue;
      if (!line.startsWith(" ") && !line.startsWith("\t")) {
        // Blank lines are wrap artifacts around a hard-broken fragment —
        // they never terminate the category; only real content lines do.
        if (line.trim()) {
          flush();
          current = null;
        }
        continue;
      }
      const entry = line.trim();
      if (!entry || moreRe.test(entry)) {
        const more = entry.match(/^\(\+(\d+) more\)$/);
        if (more && current !== null) bumpTotal(current, listed + Number(more[1]));
        continue;
      }
      fragment = appendFragment(fragment, entry);
      if (endsWithTopLevelComma(fragment)) flush();
    }
    flush();
  }

  // Dedup: if already in Modified, drop from Created (file existed before)
  for (const key of merged.Modified.keys()) merged.Created.delete(key);
  // Also remove Read entries that also appear in Modified (same file read+edited)
  for (const key of merged.Modified.keys()) merged.Read.delete(key);

  const preservedTotal = (cat: string): number => Math.max(totals[cat] ?? 0, merged[cat].size);

  const group = (kind: string) => ({
    paths: [...merged[kind].values()],
    total: preservedTotal(kind),
  });
  return { Modified: group("Modified"), Created: group("Created"), Read: group("Read") };
}

export interface HandoffState extends Omit<SectionData, "filesAndChanges" | "outstandingContext"> {
  version: 1;
  files: Files;
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((x) => typeof x === "string");
function isHandoff(value: unknown): value is HandoffState {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<HandoffState>;
  return (
    s.version === 1 &&
    typeof s.briefTranscript === "string" &&
    strings(s.sessionGoal) &&
    strings(s.commits) &&
    Array.isArray(s.toolOutcomes) &&
    s.toolOutcomes.every(
      (row) =>
        row &&
        typeof row.line === "string" &&
        typeof row.evidence === "boolean" &&
        (row.failedCommand === undefined || typeof row.failedCommand === "string"),
    ) &&
    strings(s.userDecisions) &&
    strings(s.userPreferences) &&
    strings(s.previousClaims) &&
    (["Modified", "Created", "Read"] as const).every((k) => {
      const g = s.files?.[k];
      return !!g && strings(g.paths) && Number.isSafeInteger(g.total) && g.total >= g.paths.length;
    })
  );
}

/** Read old rendered summaries only at the migration boundary. Do not assign
 * earlier inferred goals/preferences to the user on the strength of a header. */
function migrate(text: string): HandoffState {
  const s = stripRecallNotes(stripOMContent(text));
  const header = startsWithHeader(s) ? s.split(SEPARATOR, 1)[0] : "";
  const list = (name: string) =>
    sectionOf(header, name)
      .split("\n")
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2));
  return {
    version: 1,
    files: legacyFiles(extractSection(header, "Files And Changes")),
    sessionGoal: list("Recent user messages"),
    previousClaims: [
      ...list("Earlier summary (unverified)"),
      ...list("User Preferences"),
      ...list("Session Goal"),
      ...list("Commits")
        .slice(-8)
        .map((v) => "Commit claim: " + v),
    ].filter((s) => !s.startsWith("[Scope change]")),
    userPreferences: list("Earlier preference quotes"),
    userDecisions: list("User Decisions"),
    commits: [],
    toolOutcomes: list("Tool results (historical)").map((line) => ({ line, evidence: true })),
    briefTranscript: briefOf(s),
  };
}

function combineFiles(prev: Files, fresh: Files): Files {
  const excluded = new Set<string>();
  const merge = (k: keyof Files, limit: number) => {
    const paths = [...new Set([...fresh[k].paths, ...prev[k].paths])].filter(
      (p) => !excluded.has(p),
    );
    if (k === "Modified") for (const p of paths) excluded.add(p);
    return {
      paths: paths.slice(0, limit),
      total: Math.max(paths.length, prev[k].total, fresh[k].total),
    };
  };
  return {
    Modified: merge("Modified", 20),
    Created: merge("Created", 20),
    Read: merge("Read", 10),
  };
}

function recent(items: string[], limit: number, byText = false) {
  const seen = new Map<string, string>();
  for (const value of items) {
    const key = byText ? value.replace(/\s+\(#\d+\)$/, "").toLowerCase() : value;
    seen.delete(key);
    seen.set(key, value);
  }
  return [...seen.values()].slice(-limit);
}

function freshData(input: CompileInput, prior?: HandoffState) {
  const blocks = filterNoise(userSources(normalize(input.messages, input.sourceIndices)));
  const source = {
    blocks,
    messages: input.touchMessages ?? input.messages,
    fileOps: input.fileOps,
    cwd: input.cwd,
    gitTags: input.gitTags,
  };
  const activity = fileWindow(source);
  return { data: buildSections(source, activity, prior?.toolOutcomes), ...activity };
}

/** One immutable append segment, without mutable recall or previous context. */
export const compileSegment = (
  input: Omit<CompileInput, "previousSummary" | "previousState">,
): string => formatSummary(freshData(input).data);

export function compileHandoff(input: CompileInput, includeSegment = false) {
  const prev =
    input.previousSummary && isHandoff(input.previousState)
      ? input.previousState
      : migrate(input.previousSummary ?? "");
  const { data, files, tags } = freshData(input, prev);
  const sessionGoal = fitQuotes([...prev.sessionGoal, ...data.sessionGoal]);
  const state: HandoffState = {
    version: 1,
    sessionGoal,
    files: combineFiles(prev.files, files),
    previousClaims:
      sessionGoal.length >= MAX_GOALS
        ? []
        : recent(prev.previousClaims ?? [], MAX_GOALS - sessionGoal.length),
    userPreferences: recent([...prev.userPreferences, ...data.userPreferences], 10, true),
    commits: recent([...prev.commits, ...data.commits], 8),
    userDecisions: recent([...prev.userDecisions, ...data.userDecisions], MAX_DECISIONS),
    toolOutcomes: selectOutcomes([...(prev.toolOutcomes ?? []), ...(data.toolOutcomes ?? [])]),
    briefTranscript: capBrief(
      [prev.briefTranscript, data.briefTranscript].filter(Boolean).join("\n\n"),
    ),
  };
  const rendered = formatSummary({
    ...state,
    filesAndChanges: renderFiles(state.files, tags),
    outstandingContext: data.outstandingContext,
  });
  const footer = rendered ? wrapLongLines(RECALL_NOTE) : "";
  const summary = rendered ? rendered + SEPARATOR + footer : "";
  // Reuse the same selected fresh evidence (including retries of a prior
  // failure), but never copy the previous window into the new append segment.
  const segment = includeSegment ? formatSummary(data) : "";
  return { summary, state, body: rendered, footer, segment };
}

export const compile = (input: CompileInput): string => compileHandoff(input).summary;

const RECALL_NOTE_MARKER = "The conversation before this point has been compacted";

/** Return the one mutable recall-note paragraph from a complete summary. */
export const extractRecallNote = (text: string): string =>
  text
    .split(/\n\n+/)
    .find((paragraph) => paragraph.includes(RECALL_NOTE_MARKER))
    ?.trim() ?? "";

export const stripRecallNotes = (text: string): string => {
  const paragraphs = text.split(/\n\n+/);
  const kept = paragraphs.filter((p) => !p.includes(RECALL_NOTE_MARKER));
  // compile() appends the recall note after a structural separator. Removing
  // only the note paragraph leaves that separator behind, and every later
  // merge treats it as brief content — so repeated compactions accumulate
  // dangling "---" paragraphs (#215). Drop the separators that trailed the
  // note (also heals summaries written by older versions).
  while (kept.length > 0 && kept[kept.length - 1].trim() === "---") kept.pop();
  return kept.join("\n\n");
};

export const stripOMContent = (text: string): string => {
  // Remove everything from "## Reflections" or "## Observations" onward,
  // plus the instructions preamble that precedes them.
  // The preamble starts with "These are condensed memories from earlier in this session."
  // Use line-start anchoring to avoid matching inside conversation content
  const reflMatch = text.match(/^## Reflections/m);
  const reflIdx = reflMatch ? reflMatch.index! : -1;
  const obsMatch = text.match(/^## Observations/m);
  const obsIdx = obsMatch ? obsMatch.index! : -1;

  // Also detect the basic recall-guidance footer (no observation preamble)
  const basicFooterIdx = text.indexOf(
    "Use `recall` with an id to retrieve original context, or `#N:path` drill-down",
  );

  // Find the start of OM content: either the instructions preamble or the first section header
  let stripFrom = -1;
  if (reflIdx >= 0 || obsIdx >= 0) {
    const preambleIdx = text.indexOf("These are condensed memories from earlier in this session.");
    const minSectionIdx = Math.min(
      reflIdx >= 0 ? reflIdx : Infinity,
      obsIdx >= 0 ? obsIdx : Infinity,
    );
    // Old format: preamble before sections -> strip from preamble.
    // New format: preamble after sections -> strip from first section header.
    if (preambleIdx >= 0 && preambleIdx < minSectionIdx) {
      stripFrom = preambleIdx;
    } else if (minSectionIdx < Infinity) {
      stripFrom = minSectionIdx;
    }
  } else if (basicFooterIdx >= 0) {
    // Strip the basic recall-guidance footer (no observations/reflections present)
    stripFrom = basicFooterIdx;
  }

  if (stripFrom < 0) return text;

  // Also strip any trailing separators before the OM content
  let end = stripFrom;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  // Strip trailing "---" separator if present
  const beforeEnd = text.slice(0, end).trimEnd();
  if (beforeEnd.endsWith("---")) {
    return beforeEnd.slice(0, beforeEnd.length - 3).trimEnd();
  }
  return beforeEnd;
};
