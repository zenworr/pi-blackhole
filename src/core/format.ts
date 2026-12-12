import type { SectionData } from "../sections";
import { dedupPreferencesAgainstGoals } from "../extract/preferences.js";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

const section = (title: string, items: string[]): string => {
  if (items.length === 0) return "";
  const body = items.map((i) => `- ${i}`).join("\n");
  return `[${title}]\n${body}`;
};

const BRIEF_MAX_LINES = 120;
const TUI_SAFE_LINE_CHARS = 120;

/**
 * Wrap a single line of text, preserving list-item continuation indent.
 * Detects leading bullets (-, *, N.) and indents continuation lines
 * to match, so wrapped list items remain visually grouped.
 */
function wrapLineWithContinuation(line: string, maxChars: number): string[] {
  const indent = line.match(/^\s*(?:[-*]\s+|\d+\.\s+)?/)?.[0] ?? "";
  const continuationIndent = indent ? " ".repeat(Math.min(indent.length, 8)) : "";
  // Wrap at reduced width so prepending continuationIndent doesn't exceed maxChars
  const safeMaxChars = continuationIndent ? maxChars - continuationIndent.length : maxChars;
  const wrapped = wrapTextWithAnsi(line, safeMaxChars);
  if (wrapped.length <= 1 || !continuationIndent) return wrapped;
  return [wrapped[0], ...wrapped.slice(1).map((l) => continuationIndent + l)];
}

export const wrapLongLines = (text: string, maxChars = TUI_SAFE_LINE_CHARS): string =>
  text
    .split("\n")
    .flatMap((line) => wrapLineWithContinuation(line, maxChars))
    .join("\n");

export const capBrief = (text: string): string => {
  // Protect the most recent response even when tokenization sees its whole
  // body as a single word. Keep the citation at the end of the line.
  const lines = text
    .split("\n")
    .map((line) =>
      line.length <= 4800
        ? line
        : line.slice(0, 3200).replace(/[\uD800-\uDBFF]$/, "") +
          " […] " +
          line.slice(-1500).replace(/^[\uDC00-\uDFFF]/, ""),
    );
  // Cap the unwrapped transcript before storing it. A single tool or notice
  // can otherwise occupy thousands of display lines on its own.
  const budget = BRIEF_MAX_LINES * 60;
  if (lines.length <= BRIEF_MAX_LINES && text.length <= budget) return lines.join("\n");
  let start = lines.length;
  let length = 0;
  while (start > 0 && lines.length - start < BRIEF_MAX_LINES) {
    const n = lines[start - 1].length + 1;
    if (length + n > budget) break;
    length += n;
    start--;
  }
  if (start === lines.length) return `...(${lines.length} earlier lines omitted)`;
  const kept = lines.slice(start);
  // Find first section header to avoid cutting mid-section
  let firstHeader = kept.findIndex((l) => /^\[.+\]/.test(l));
  if (firstHeader < 0) {
    // No header in the kept window — scan for any bracket-delimited anchor
    // (e.g., tool name, inline reference) to avoid starting mid-paragraph.
    const anyAnchor = kept.findIndex((l) => /^\[[^\]]+\]/.test(l));
    if (anyAnchor > 0) firstHeader = anyAnchor;
  }
  // A native/older summary may not have role headings. Don't discard its
  // retained tail just because the next short request has one.
  const role = /^\[(?:user|assistant|context|tool_error)\]/;
  const nativePrefix =
    firstHeader > 0 &&
    role.test(kept[firstHeader]) &&
    !lines.slice(0, start).some((l) => role.test(l));
  const clean = firstHeader > 0 && !nativePrefix ? kept.slice(firstHeader) : kept;
  const omitted = lines.length - clean.length;
  return `...(${omitted} earlier lines omitted)\n\n${clean.join("\n")}`;
};

export const RECALL_NOTE =
  "The conversation before this point has been compacted into the summary above. " +
  "Details not captured here — exact code, error messages, file paths — are only recoverable via `recall`. " +
  "Use `recall` to search the session history. Do not redo work already completed.";

export const formatSummary = (data: SectionData): string => {
  const headerParts = [
    section("Earlier summary (unverified)", data.previousClaims ?? []),
    section("Recent user messages", data.sessionGoal),
    section(
      "Tool results (historical)",
      (data.toolOutcomes ?? []).map((o) => o.line),
    ),
    section("Files And Changes", data.filesAndChanges),
    section("Commits", data.commits),
    section(
      "Earlier reports (not current status)",
      data.outstandingContext.filter(
        (line) =>
          !data.sessionGoal.includes(line.replace(/^\[user\] /, "")) &&
          !data.briefTranscript.includes(line.replace(/^\[assistant\] /, "")),
      ),
    ),
    section(
      "Earlier preference quotes",
      dedupPreferencesAgainstGoals(data.userPreferences, data.sessionGoal),
    ),
    section("User Decisions", data.userDecisions),
  ].filter(Boolean);

  const parts: string[] = [];
  if (headerParts.length > 0) {
    parts.push(headerParts.join("\n\n"));
  }
  if (data.briefTranscript) {
    parts.push(capBrief(data.briefTranscript));
  }

  if (parts.length === 0) return "";

  // NOTE: RECALL_NOTE is appended by compile(), not here.
  // It is appended once by `compile()` at the very end, after merge-with-previous,
  // to avoid the note compounding inside the brief transcript across compactions.
  return wrapLongLines(parts.join("\n\n---\n\n"));
};
