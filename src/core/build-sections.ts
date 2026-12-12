/**
 * Section building — parses normalized blocks into structured sections.
 *
 * Upstream: https://github.com/sting8k/pi-vcc (src/core/build-sections.ts)
 * Modified by pi-blackhole:
 * - Files And Changes also attributes files from raw session messages via
 *   the file-touch collector (src/extract/file-touch.ts), covering anchor-
 *   based edit tools and bash mutations that PATH_KEYS matching cannot see.
 */
import type { Message } from "@earendil-works/pi-ai";
import type { FileOps, NormalizedBlock } from "../types";
import { clipSentence, firstLine, nonEmptyLines } from "./content";
import type { SectionData } from "../sections";
import { extractGoals } from "../extract/goals";
import { extractFiles, formatFileList } from "../extract/files";
import { collectFilesTouched } from "../extract/file-touch";
import { extractPreferences } from "../extract/preferences";
import { extractOutcomes } from "../extract/outcomes.js";
import { extractUserDecisions } from "../extract/user-decisions";
import { extractCommits, formatCommits } from "../extract/commits";
import { buildBriefSections, stringifyBrief } from "./brief";

export interface BuildSectionsInput {
  blocks: NormalizedBlock[];
  /** Raw pre-conversion session messages — enables file-touch attribution. */
  messages?: Message[];
  /** Working directory for relative-path merging in file-touch attribution. */
  cwd?: string;
  /** Pi's own file-op seed lists (read/written/edited). */
  fileOps?: FileOps;
  /** Git working-tree tags (abs path → "staged"/"new"/…), see src/extract/git-status.ts. */
  gitTags?: Map<string, string>;
}

const BLOCKER_RE =
  /\b(fail(ed|s|ure|ing)?|broken|cannot|can't|won't work|does not work|doesn't work|still (broken|failing|wrong)|blocked|blocker|not (fixed|resolved|working)|crash(es|ed|ing)?)\b/i;

// CJK failure/blocker stems — no \b (CJK has no word boundaries). Kept to
// unambiguous failure words; conversational hedges like 不行 and 不对 are
// excluded to avoid chit-chat matches.
const BLOCKER_CJK_RE = /失败|报错|错误|卡住|崩溃/;

// Benign technical compounds that contain a failure stem but describe
// mechanism, not malfunction ("add error handling" is not a blocker).
// Stripped before the stem test, so a line only flags on a *residual* stem:
// a line with both ("the error handling still 报错") still fires via 报错.
const CJK_BENIGN_RE = /错误(?:处理|信息|消息|码|类型|日志|堆栈)|失败(?:重试|率)/g;

// Sentence-like start: capital letter, code identifier, quote, CJK bracket —
// or any CJK character (CJK sentences start with a han character, not ASCII
// capitals). 【/『/「 lead bracketed CJK headings like 【报错】服务启动失败.
const SENTENCE_START_RE = /^\s*["'`*_【『「]?[A-Z`\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

const OUTSTANDING_CLIP = 200;

// Bounds for path-token scanning: tool results can carry multi-megabyte
// encoded blobs, so neither the scanned length nor the collected token set
// may grow without bound. Real paths are short, so a head+tail window still
// reaches a relevant path at either end of a result while the blob middle is
// skipped; the token cap additionally bounds the error/success intersection.
const MAX_PATH_TOKENS = 200;
const PATH_SCAN_HEAD = 8000;
const PATH_SCAN_TAIL = 8000;

/** Path-like tokens (`src/a.ts`, `/repo/b.md`) used to match an error to its retry. */
export const pathTokens = (text: string): Set<string> => {
  const out = new Set<string>();
  // Scan each token once without overlapping repetitions that backtrack on encoded blobs.
  const scan = (chunk: string): void => {
    for (const m of chunk.matchAll(
      /(?<![A-Za-z0-9_.$/-])[A-Za-z0-9_.$/-]*(?<=[A-Za-z0-9_-])\.[A-Za-z0-9]{1,5}\b/g,
    )) {
      out.add(m[0].toLowerCase());
      if (out.size >= MAX_PATH_TOKENS) break;
    }
  };
  if (text.length <= PATH_SCAN_HEAD + PATH_SCAN_TAIL) {
    scan(text);
  } else {
    scan(text.slice(0, PATH_SCAN_HEAD));
    if (out.size < MAX_PATH_TOKENS) scan(text.slice(-PATH_SCAN_TAIL));
  }
  return out;
};

const extractOutstandingContext = (blocks: NormalizedBlock[]): string[] => {
  const pending: { index: number; text: string }[] = [];
  const seen = new Set<string>();
  const push = (index: number, text: string) => {
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    pending.push({ index, text });
  };

  // An error retried successfully later in the window is resolved, not
  // outstanding. Bash errors extinguish only when the identical command
  // later succeeds — a different command succeeding says nothing about the
  // failure (e.g. tests fail, then `git status` works: the failure stands).
  // Other tools extinguish on a later success sharing a path-like token
  // with the error text (same file fixed); with no path tokens on either
  // side, same-tool success is enough.
  interface ErrorEntry {
    name: string;
    index: number;
    command?: string;
    paths: Set<string>;
    text: string;
  }
  const errors: ErrorEntry[] = [];
  const successes: { name: string; index: number; command?: string; paths: Set<string> }[] = [];
  const lastCallCommand = new Map<string, string>();
  blocks.forEach((b, index) => {
    if (b.kind === "tool_call") {
      if (b.name === "bash" && typeof b.args.command === "string") {
        lastCallCommand.set(b.name, b.args.command);
      }
      return;
    }
    // Modern Pi results are handled by the ID-paired chronological evidence
    // section. The following path heuristic is only for imported, ID-less logs.
    if (b.kind !== "tool_result" || b.toolCallId) return;
    if (b.isError) {
      errors.push({
        name: b.name,
        index,
        command: lastCallCommand.get(b.name),
        paths: pathTokens(b.text),
        text: b.text,
      });
    } else {
      successes.push({
        name: b.name,
        index,
        command: lastCallCommand.get(b.name),
        paths: pathTokens(b.text),
      });
    }
  });

  // Other tools extinguish on a later success sharing a path-like token
  // with the error text (same file fixed); only when neither side carries
  // any path token is same-tool success enough — a pathless success says
  // nothing about the file a path-bearing error mentions.
  const isExtinguished = (e: ErrorEntry): boolean =>
    successes.some((s) => {
      if (s.name !== e.name || s.index <= e.index) return false;
      if (e.name === "bash") return s.command !== undefined && s.command === e.command;
      if (e.paths.size > 0 || s.paths.size > 0) {
        return [...e.paths].some((p) => s.paths.has(p));
      }
      return true;
    });
  for (const e of errors) {
    if (isExtinguished(e)) continue;
    push(e.index, `[${e.name}] ${firstLine(e.text, OUTSTANDING_CLIP)}`);
  }

  blocks.forEach((b, index) => {
    if (b.kind === "tool_result" && b.isError) return;

    if (b.kind === "assistant" || b.kind === "user") {
      for (const line of nonEmptyLines(b.text)) {
        // Benign-compound strip first: mechanism discussion must not flag.
        const scannable = line.replace(CJK_BENIGN_RE, "");
        if (!BLOCKER_RE.test(scannable) && !BLOCKER_CJK_RE.test(scannable)) continue;
        if (/\b(?:no|zero|0|without)\b.{0,80}\bfail\w*\b/i.test(scannable)) continue;
        // CJK conveys ~2-3x the information per char — 15 is an English floor.
        // A short failure report (失败了) is complete at 3 chars.
        const minLength = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(line) ? 2 : 15;
        if (line.length < minLength) continue;
        // Skip continuation fragments (sub-bullets, parentheticals, dangling clauses)
        if (/^\s*[-*+>]\s/.test(line)) continue;
        if (/^\s*\(/.test(line)) continue;
        // Require sentence-like start: capital/quote, or any CJK character
        if (!SENTENCE_START_RE.test(line)) continue;
        const clipped =
          b.kind === "user"
            ? `[user] ${clipSentence(line, OUTSTANDING_CLIP)}`
            : clipSentence(line, OUTSTANDING_CLIP);
        const before = seen.size;
        push(
          index,
          (b.kind === "assistant" ? "[assistant] " : "") +
            clipped +
            (b.sourceIndex == null ? "" : ` (#${b.sourceIndex})`),
        );
        if (seen.size > before) break;
      }
    }
  });

  // Chronological (errors and prose interleaved as they occurred), keep recent.
  pending.sort((a, z) => a.index - z.index);
  return pending.slice(-5).map((p) => p.text);
};

export type Files = Record<"Modified" | "Created" | "Read", { paths: string[]; total: number }>;

export function fileWindow(input: BuildSectionsInput) {
  const touched = input.messages ? collectFilesTouched(input.messages, input.cwd) : [];
  const act = extractFiles(input.blocks, input.fileOps, touched, input.gitTags, input.cwd);
  for (const p of act.modified) act.created.delete(p);
  const take = (items: Set<string>, limit: number) => ({
    paths: [...items].slice(0, limit),
    total: items.size,
  });
  const files: Files = {
    Modified: take(act.modified, 20),
    Created: take(act.created, 20),
    Read: take(act.read, 10),
  };
  return { files, tags: act.gitTags };
}

export function renderFiles(files: Files, tags?: Map<string, string>): string[] {
  const lines: string[] = [];
  for (const kind of ["Modified", "Created", "Read"] as const) {
    const { paths, total } = files[kind];
    if (!paths.length) continue;
    const listed = paths.map((p) => (tags?.has(p) ? p + " (" + tags.get(p) + ")" : p));
    if (kind === "Read")
      lines.push(
        "Read: " +
          listed.join(", ") +
          (total > listed.length ? " (+" + (total - listed.length) + " more)" : ""),
      );
    else lines.push(formatFileList(kind, listed, 20, total));
  }
  return lines;
}

export const buildSections = (
  input: BuildSectionsInput,
  activity = fileWindow(input),
  previousResults?: SectionData["toolOutcomes"],
): SectionData => {
  const { blocks } = input;
  return {
    sessionGoal: extractGoals(blocks),
    outstandingContext: extractOutstandingContext(blocks),
    toolOutcomes: extractOutcomes(blocks, previousResults),
    filesAndChanges: renderFiles(activity.files, activity.tags),
    commits: formatCommits(extractCommits(blocks)),
    userPreferences: extractPreferences(blocks),
    userDecisions: extractUserDecisions(blocks),
    briefTranscript: stringifyBrief(buildBriefSections(blocks)),
  };
};
