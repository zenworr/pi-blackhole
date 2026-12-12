import type { NormalizedBlock } from "../types.js";
import { sanitize } from "../core/sanitize.js";
import { pairToolCalls } from "./tool-evidence.js";
import { shellSegments } from "./shell-evidence.js";

interface CommitInfo {
  hash: string;
  message: string;
  /** Global (#N) recall index of the invoking command. */
  sourceIndex?: number;
}

// A Git confirmation, not a range, hash-like CI identifier or proposed subject.
// A branch can't contain whitespace; detached HEAD and the root marker can.
const CONFIRMATION =
  /^\[(?:detached HEAD|[^\s[\]]+)(?: \(root-commit\))? ([0-9a-f]{7,64})\](?:[ \t]+([^\r\n]*))?$/gm;
const PREFIX =
  /^(?:[A-Za-z_]\w*=|(?:sudo|env|time|nice|nohup|command|exec|if|then|else|elif|do|!|\{)$)/;
const TAKES_VALUE = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

function invokesCommit(words: string[]): boolean {
  let i = 0;
  while (i < words.length && PREFIX.test(words[i])) i++;
  if (!/(?:^|\/)git$/.test(words[i++] ?? "")) return false;
  while (words[i]?.startsWith("-")) {
    const option = words[i++];
    if (["--help", "-h", "--version", "-v"].includes(option)) return false;
    if (TAKES_VALUE.has(option)) i++;
  }
  // -n is --no-verify, not --dry-run, for git commit.
  return words[i] === "commit" && !words.includes("--dry-run", i + 1);
}

export const extractCommits = (blocks: NormalizedBlock[]): CommitInfo[] => {
  const { byResult } = pairToolCalls(blocks);
  const commits = new Map<string, CommitInfo>();
  const record = (command: string, output: string, sourceIndex?: number) => {
    if (
      !command.includes("commit") ||
      !shellSegments(command, { keepCompletePrefix: true }).some(({ words }) =>
        invokesCommit(words),
      )
    )
      return;
    // The shell or tool may fail *after* Git commits (e.g. a rejected push).
    // Keep each positive confirmation, never infer success from exit code alone.
    for (const [, hash, subject] of sanitize(output).matchAll(CONFIRMATION)) {
      const message = subject?.trim() || "(message not captured)";
      const key = hash + ":" + message;
      if (!commits.has(key)) commits.set(key, { hash, message, sourceIndex });
    }
  };
  for (const b of blocks) {
    if (b.kind === "tool_result" && b.name === "bash") {
      const call = byResult.get(b);
      if (typeof call?.args.command === "string")
        record(call.args.command, b.text, call.sourceIndex);
    } else if (b.kind === "bash") {
      record(b.command, b.output, b.sourceIndex);
    }
  }
  return [...commits.values()];
};

export const formatCommits = (commits: CommitInfo[], limit = 8): string[] =>
  commits
    .slice(-limit)
    .map(
      ({ hash, message, sourceIndex }) =>
        hash + ": " + message + (sourceIndex != null ? " (#" + sourceIndex + ")" : ""),
    );
