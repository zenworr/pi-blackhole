/**
 * File-touch attribution — which files did the agent actually mutate in this session?
 *
 * Ported from k0valik/pi-files-touched (files-touched-core.ts), adapted to
 * blackhole's pipeline:
 *  - operates on `Message[]` (pi-ai) instead of SessionEntry[], so it runs on
 *    the raw pre-conversion messages already available at compaction time;
 *  - shared tool pairing and shell lexing for raw and normalized calls;
 *  - anchor-based edit tools (pi-hashline-edit-pro `replace`/`insert`) carry no
 *    path in their arguments — the resolved path is recovered from the tool
 *    result text ("Successfully replaced in <path>.", "Successfully wrote N
 *    bytes to <path>.");
 *  - no git-root/display machinery: callers get canonical paths and use their
 *    own display trimming (see src/extract/files.ts longestCommonDirPrefix).
 *
 * Runs only during compaction (via buildSections), never per tool call.
 */
import path from "node:path";
import { homedir } from "node:os";

import { textOf } from "../core/content.js";
import { pairToolCalls, nestedToolCalls, toolIdentity } from "./tool-evidence.js";
import { shellSegments } from "./shell-evidence.js";
import type { NormalizedBlock } from "../types.js";
import type { Message } from "@earendil-works/pi-ai";

export type FileTouchOperation = "read" | "write" | "edit" | "move" | "delete";

export interface FilesTouchedEntry {
  path: string;
  operations: Set<FileTouchOperation>;
  /** Operation applied most recently — used to drop files deleted later in the session. */
  lastOperation: FileTouchOperation;
  lastTimestamp: number;
}

type FileTrackingAction =
  | { kind: "touch"; path: string; operation: FileTouchOperation }
  | { kind: "move"; from: string; to: string };

type ParsedRootPrefixedPath = {
  root: string;
  relativePath: string;
};

type RootInfo = {
  absolutePath: string;
  name: string;
};

function uniqStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }

    seen.add(trimmed);
    out.push(trimmed);
  }

  return out;
}

function normalizePathSeparators(value: string): string {
  return value.replace(/\\/g, "/");
}

function normalizeSegments(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return "";
  }
  const normalized = normalizePathSeparators(value);
  const segments: string[] = [];

  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") {
      continue;
    }

    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
        continue;
      }
    }

    segments.push(segment);
  }

  return segments.join("/");
}

function normalizeRelativePath(value: string): string {
  return normalizeSegments(value.trim());
}

function normalizeAbsolutePath(value: string): string {
  const normalized = normalizePathSeparators(value.trim());
  const windowsMatch = normalized.match(/^([A-Za-z]:)(?:\/(.*))?$/);
  if (windowsMatch) {
    const segments = normalizeSegments(windowsMatch[2] || "");
    return segments ? `${windowsMatch[1]}/${segments}` : `${windowsMatch[1]}/`;
  }

  const segments = normalizeSegments(normalized);
  return segments ? `/${segments}` : "/";
}

function isAbsolutePath(value: string): boolean {
  const normalized = normalizePathSeparators(value.trim());
  return normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized);
}

function stripReadSliceSuffix(value: string): string {
  return value.replace(/:(\d+)-(\d+)$/, "");
}

function firstDefinedString(...values: Array<unknown>): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }

  return null;
}

function parseRootPrefixedPath(value: string): ParsedRootPrefixedPath | null {
  const normalized = normalizePathSeparators(value.trim());
  if (!normalized || isAbsolutePath(normalized)) {
    return null;
  }

  const match = normalized.match(/^([^/:]+):(.*)$/);
  if (!match) {
    return null;
  }

  const root = match[1];
  if (/^[A-Za-z]$/.test(root)) {
    return null;
  }

  const relativePath = normalizeRelativePath(match[2]);
  if (!relativePath) {
    return null;
  }

  return {
    root,
    relativePath,
  };
}

function splitPathSegments(value: string): string[] {
  return normalizePathSeparators(value).split("/").filter(Boolean);
}

function deriveRootFromAbsoluteAndRelative(absPath: string, relativePath: string): string | null {
  const absSegments = splitPathSegments(normalizeAbsolutePath(absPath));
  const relSegments = splitPathSegments(normalizeRelativePath(relativePath));
  if (relSegments.length === 0 || absSegments.length <= relSegments.length) {
    return null;
  }

  for (let index = 1; index <= relSegments.length; index += 1) {
    if (absSegments[absSegments.length - index] !== relSegments[relSegments.length - index]) {
      return null;
    }
  }

  const derivedSegments = absSegments.slice(0, absSegments.length - relSegments.length);
  const firstSegment = derivedSegments[0] || "";
  if (/^[A-Za-z]:$/.test(firstSegment)) {
    return derivedSegments.join("/");
  }
  return `/${derivedSegments.join("/")}`;
}

function inferRootMappings(paths: string[]): Map<string, string> {
  const absolutePaths = uniqStrings(
    paths.filter((value) => isAbsolutePath(value)).map((value) => normalizeAbsolutePath(value)),
  );
  const rootRefs = paths
    .map((value) => parseRootPrefixedPath(value))
    .filter((value): value is ParsedRootPrefixedPath => Boolean(value));
  const scoresByRoot = new Map<string, Map<string, number>>();

  for (const ref of rootRefs) {
    const rootScores = scoresByRoot.get(ref.root) ?? new Map<string, number>();
    for (const absolutePath of absolutePaths) {
      const candidateRoot = deriveRootFromAbsoluteAndRelative(absolutePath, ref.relativePath);
      if (!candidateRoot) {
        continue;
      }

      const bonus = path.basename(candidateRoot) === ref.root ? 2 : 1;
      rootScores.set(candidateRoot, (rootScores.get(candidateRoot) ?? 0) + bonus);
    }

    scoresByRoot.set(ref.root, rootScores);
  }

  const out = new Map<string, string>();
  for (const [root, scores] of scoresByRoot) {
    const ranked = [...scores.entries()].sort((left, right) => right[1] - left[1]);
    if (ranked.length === 0) {
      continue;
    }

    if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) {
      continue;
    }

    out.set(root, ranked[0][0]);
  }

  return out;
}

function getCurrentRootInfo(cwd: string | null | undefined): RootInfo | null {
  if (!cwd || !isAbsolutePath(cwd)) {
    return null;
  }

  const absolutePath = normalizeAbsolutePath(cwd);
  return {
    absolutePath,
    name: path.basename(absolutePath),
  };
}

function buildRootMappings(paths: string[], currentRoot: RootInfo | null): Map<string, string> {
  const mappings = inferRootMappings(paths);
  if (currentRoot) {
    mappings.set(currentRoot.name, currentRoot.absolutePath);
  }
  return mappings;
}

function canonicalPath(
  value: string,
  rootMappings: Map<string, string>,
  currentRoot: RootInfo | null,
): string {
  const p = stripReadSliceSuffix(value.trim());
  if (!p || /[\r\n]/.test(p)) return "";
  if (isAbsolutePath(p)) return normalizeAbsolutePath(p);
  // Ordinary relative paths start at cwd even if their first component
  // has the same name as cwd. Only root:relative references use aliases.
  const ref = parseRootPrefixedPath(p);
  if (ref) {
    const root = rootMappings.get(ref.root);
    return root ? normalizeAbsolutePath(root + "/" + ref.relativePath) : p;
  }
  return currentRoot
    ? normalizeAbsolutePath(currentRoot.absolutePath + "/" + p)
    : normalizeRelativePath(p);
}

function extractJsonObject(text: string, prefix: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(prefix)) {
    return null;
  }

  const jsonText = trimmed.slice(prefix.length).trim();
  if (!jsonText.startsWith("{")) {
    return null;
  }

  try {
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Like extractJsonObject but searches for the prefix anywhere in the text. */
function extractJsonObjectAnywhere(text: string, prefix: string): Record<string, unknown> | null {
  const idx = text.indexOf(prefix);
  if (idx === -1) return null;
  const after = text.slice(idx + prefix.length).trim();
  if (!after.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(after);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractFileActionsFromJson(args: Record<string, unknown>): FileTrackingAction | null {
  const action = typeof args.action === "string" ? args.action : "";
  const targetPath = typeof args.path === "string" ? args.path : null;
  const newPath = typeof args.new_path === "string" ? args.new_path : null;
  if (action === "create" && targetPath) {
    return { kind: "touch", path: targetPath, operation: "write" };
  }
  if (action === "delete" && targetPath) {
    return { kind: "touch", path: targetPath, operation: "delete" };
  }
  if (action === "move" && targetPath && newPath) {
    return { kind: "move", from: targetPath, to: newPath };
  }
  return null;
}

function actionAlreadyCaptured(
  existing: FileTrackingAction[],
  action: FileTrackingAction,
): boolean {
  for (const a of existing) {
    if (a.kind !== action.kind) continue;
    if (a.kind === "move" && action.kind === "move") {
      if (a.from === action.from && a.to === action.to) return true;
    } else if (a.kind === "touch" && action.kind === "touch") {
      if (a.path === action.path && a.operation === action.operation) return true;
    }
  }
  return false;
}

function extractCliNamedArg(cmd: string, key: string): string | null {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = cmd.match(new RegExp(`(?:^|\\s)${escapedKey}=(?:"([^"]+)"|'([^']+)'|(\\S+))`));
  return firstDefinedString(...(match?.slice(1) ?? []));
}

function commandStartsWith(cmd: string, name: string): boolean {
  const trimmed = cmd.trim();
  return trimmed === name || trimmed.startsWith(`${name} `);
}

function extractReadPathFromCliCommand(cmd: string): string | null {
  const readFileMatch = cmd.match(/(?:^|\s)read_file\s+.*?\bpath=(?:"([^"]+)"|'([^']+)'|(\S+))/);
  if (readFileMatch) {
    return stripReadSliceSuffix(firstDefinedString(...readFileMatch.slice(1)) ?? "");
  }

  const simpleReadMatch = cmd.match(/^(?:read|cat)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  if (simpleReadMatch) {
    return stripReadSliceSuffix(firstDefinedString(...simpleReadMatch.slice(1)) ?? "");
  }

  return null;
}

function stripShellCommandWrappers(tokens: string[]): string[] {
  let current = [...tokens];

  while (current.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(current[0])) {
    current = current.slice(1);
  }

  for (const wrapper of ["command", "env", "noglob", "sudo"]) {
    if (current[0] !== wrapper) {
      continue;
    }

    current = current.slice(1);
    while (current.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(current[0])) {
      current = current.slice(1);
    }
  }

  return current;
}

function extractShellOperands(tokens: string[]): string[] {
  const operands: string[] = [];
  let allowFlags = true;

  for (const token of tokens) {
    if (allowFlags && token === "--") {
      allowFlags = false;
      continue;
    }

    if (allowFlags && token.startsWith("-")) {
      continue;
    }

    operands.push(token);
  }

  return operands;
}

function extractHeadTailReadOperands(tokens: string[]): string[] {
  const operands: string[] = [];
  let allowFlags = true;
  let skipNextOptionValue = false;

  for (const token of tokens) {
    if (skipNextOptionValue) {
      skipNextOptionValue = false;
      continue;
    }

    if (allowFlags && token === "--") {
      allowFlags = false;
      continue;
    }

    if (
      allowFlags &&
      (token === "-n" || token === "-c" || token === "--lines" || token === "--bytes")
    ) {
      skipNextOptionValue = true;
      continue;
    }

    if (allowFlags && (token.startsWith("-") || /^[+]\d+[bcflkm]?$/.test(token))) {
      continue;
    }

    operands.push(token);
  }

  return operands;
}

function isIgnoredRedirectTarget(value: string): boolean {
  return (
    /^&(?:\d+|-)$/.test(value) ||
    value === "/dev/null" ||
    value === "/dev/stderr" ||
    value === "/dev/stdout"
  );
}

function isLiteralShellPathOperand(value: string): boolean {
  return (
    !!value &&
    value !== "-" &&
    !value.startsWith("~") &&
    !/[`$*?{}[\]<>\r\n]/.test(value) &&
    !value.includes("://")
  );
}

function pushShellTouch(
  actions: FileTrackingAction[],
  pathValue: string,
  operation: FileTouchOperation,
): void {
  if (
    isLiteralShellPathOperand(pathValue) &&
    !isIgnoredRedirectTarget(pathValue) &&
    !/^(?:\.{1,2}|.*\/)$/.test(pathValue)
  ) {
    actions.push({ kind: "touch", path: pathValue, operation });
  }
}

function pushShellMove(actions: FileTrackingAction[], from: string, to: string): void {
  if (
    isLiteralShellPathOperand(from) &&
    isLiteralShellPathOperand(to) &&
    !/^(?:\.{1,2}|.*\/)$/.test(to)
  ) {
    actions.push({ kind: "move", from, to });
  }
}

function extractRedirectWriteTargets(tokens: string[], actions: FileTrackingAction[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token === ">" || token === ">>" || token === "2>" || token === "2>>") {
      if (i + 1 < tokens.length && !isIgnoredRedirectTarget(tokens[i + 1])) {
        if (tokens[i + 1] === "|") {
          if (i + 2 < tokens.length && !isIgnoredRedirectTarget(tokens[i + 2])) {
            pushShellTouch(actions, tokens[i + 2], "write");
          }
          i += 2;
        } else {
          pushShellTouch(actions, tokens[i + 1], "write");
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }

    if (
      (token.startsWith(">>") || token.startsWith("2>>")) &&
      token.length > (token.startsWith("2") ? 3 : 2)
    ) {
      const target = token.slice(token.startsWith("2") ? 3 : 2);
      if (!isIgnoredRedirectTarget(target)) {
        pushShellTouch(actions, target, "write");
      }
      continue;
    }

    if (
      (token.startsWith(">") || token.startsWith("2>")) &&
      token.length > (token.startsWith("2") ? 2 : 1)
    ) {
      const target = token.slice(token.startsWith("2") ? 2 : 1);
      if (!isIgnoredRedirectTarget(target)) {
        pushShellTouch(actions, target, "write");
      }
      continue;
    }
  }
}

function stripRedirectTokens(tokens: string[]): string[] {
  const result: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (
      token === ">" ||
      token === ">>" ||
      token === "2>" ||
      token === "2>>" ||
      token === ">|" ||
      token === "<"
    ) {
      i += 1;
      continue;
    }

    if (token === "<<" || token === "<<-" || token === "<<~") {
      i += 1;
      continue;
    }

    if (
      token.startsWith(">>") ||
      token.startsWith(">") ||
      token.startsWith("2>>") ||
      token.startsWith("2>") ||
      token.startsWith("<<") ||
      token.startsWith("<")
    ) {
      continue;
    }

    result.push(token);
  }

  return result;
}

function parseBashActions(cmd: string): FileTrackingAction[] {
  const actions: FileTrackingAction[] = [];
  const segments = shellSegments(cmd);
  // A zero exit says nothing about either side of ||, a background
  // process, or conditional branches. Don't guess which actions ran.
  if (
    segments.some(
      ({ after, words }) =>
        after === "||" ||
        after === "&" ||
        after === "(" ||
        after === ")" ||
        /^(if|do|then|else|while|for|case|until|!)$/.test(words[0]),
    )
  )
    return [];
  let base = "";
  let pipefail = false;
  let errexit = false;
  for (const [i, { words: tokens, after }] of segments.entries()) {
    const command = stripShellCommandWrappers(stripRedirectTokens(tokens));
    if (command[0] === "set") {
      pipefail = command.includes("pipefail") && !command.includes("+o");
      errexit =
        command.some((flag) => /^-[a-z]*e[a-z]*$/.test(flag)) ||
        (command.includes("errexit") && !command.includes("+o"));
    }
    if (command[0] === "pushd" || command[0] === "popd") return [];
    if (command[0] === "cd") {
      if (after !== "&&" && !(after === ";" && errexit)) return [];
      // Even with errexit, a failed cd on the left of && need not abort.
      // A subsequent independent command could run in the old directory.
      if (after === "&&" && segments.slice(i + 1, -1).some((s) => s.after === ";")) return [];
      const dir = command[1] === "--" ? command[2] : command[1];
      if (!dir || !isLiteralShellPathOperand(dir)) return [];
      base = isAbsolutePath(dir) ? dir : path.posix.join(base, dir);
      continue;
    }
    // A following independent command may mask the preceding failure.
    if (i < segments.length - 1 && after === ";" && !errexit) {
      actions.length = 0;
      continue;
    }
    // Without pipefail, a successful consumer says nothing about a producer.
    if (after === "|" && !pipefail) continue;
    const resolve = (p: string) => (base && !isAbsolutePath(p) ? path.posix.join(base, p) : p);
    for (const action of segmentActions(tokens, command)) {
      actions.push(
        action.kind === "move"
          ? { kind: "move", from: resolve(action.from), to: resolve(action.to) }
          : { ...action, path: resolve(action.path) },
      );
    }
  }
  return actions;
}

function segmentActions(tokens: string[], command: string[]): FileTrackingAction[] {
  const actions: FileTrackingAction[] = [];
  extractRedirectWriteTargets(tokens, actions);
  if (
    command.includes("--dry-run") ||
    command.includes("--no-clobber") ||
    (command[0] === "git" && command.includes("--cached")) ||
    (["git", "cp", "mv", "rsync"].includes(command[0]) &&
      command.some((t) => /^-[a-z]*n[a-z]*$/i.test(t)))
  )
    return actions;
  if (command[0] === "git" && command[1] === "mv") {
    const operands = extractShellOperands(command.slice(2));
    if (operands.length === 2) {
      pushShellMove(actions, operands[0], operands[1]);
    }
    return actions;
  }

  if (command[0] === "git" && command[1] === "rm") {
    for (const operand of extractShellOperands(command.slice(2))) {
      pushShellTouch(actions, operand, "delete");
    }
    return actions;
  }

  if (command[0] === "mv") {
    const operands = extractShellOperands(command.slice(1));
    if (operands.length === 2) {
      pushShellMove(actions, operands[0], operands[1]);
    }
    return actions;
  }

  if (
    command[0] === "rm" ||
    command[0] === "trash" ||
    command[0] === "trash-put" ||
    command[0] === "unlink"
  ) {
    for (const operand of extractShellOperands(command.slice(1))) {
      pushShellTouch(actions, operand, "delete");
    }
    return actions;
  }

  if (command[0] === "sed") {
    if (command.some((t) => /^-[a-z]*i/.test(t))) {
      const files: string[] = [];
      let hasScript = false;
      for (let i = 1; i < command.length; i++) {
        const arg = command[i];
        if (["-e", "-f", "--expression", "--file"].includes(arg)) {
          hasScript = true;
          i++;
        } else if (/^(-[ef].+|--(?:expression|file)=)/.test(arg)) hasScript = true;
        else if (!arg.startsWith("-")) {
          if (hasScript) files.push(arg);
          hasScript = true;
        }
      }
      for (const file of files) pushShellTouch(actions, file, "edit");
    }
    return actions;
  }

  if (command[0] === "cp" || command[0] === "rsync") {
    const operands = extractShellOperands(command.slice(1));
    if (operands.length >= 2) {
      pushShellTouch(actions, operands[operands.length - 1], "write");
    }
    return actions;
  }

  if (command[0] === "tee") {
    for (const operand of extractShellOperands(command.slice(1))) {
      pushShellTouch(actions, operand, "write");
    }
    return actions;
  }

  if (command[0] === "touch") {
    if (command.includes("-c") || command.includes("--no-create")) return actions;
    for (let i = 1; i < command.length; i++) {
      const token = command[i];
      if (["-r", "-d", "-t", "--date", "--reference"].includes(token)) i++;
      else if (!token.startsWith("-")) pushShellTouch(actions, token, "write");
    }
    return actions;
  }

  if (command[0] === "patch") {
    const operands = extractShellOperands(command.slice(1));
    if (operands.length >= 1) {
      pushShellTouch(actions, operands[0], "edit");
    }
    return actions;
  }

  if (command[0] === "curl") {
    for (let i = 1; i < command.length; i++) {
      if ((command[i] === "-o" || command[i] === "--output") && i + 1 < command.length) {
        pushShellTouch(actions, command[i + 1], "write");
        break;
      }
    }
    return actions;
  }

  if (command[0] === "wget") {
    for (let i = 1; i < command.length; i++) {
      if ((command[i] === "-O" || command[i] === "--output-document") && i + 1 < command.length) {
        pushShellTouch(actions, command[i + 1], "write");
        break;
      }
    }
    return actions;
  }

  if (command[0] === "cat") {
    for (const operand of extractShellOperands(command.slice(1))) {
      pushShellTouch(actions, operand, "read");
    }
    return actions;
  }

  if (command[0] === "head" || command[0] === "tail") {
    for (const operand of extractHeadTailReadOperands(command.slice(1))) {
      pushShellTouch(actions, operand, "read");
    }
    return actions;
  }
  return actions;
}

function parseRpExecActions(cmd: string): FileTrackingAction[] {
  const normalized = cmd.trim();
  if (!normalized) {
    return [];
  }

  const actions: FileTrackingAction[] = [];

  // Search both per-line (common single-line JSON) and full-string
  // (multi-line JSON objects) to catch all patterns.
  const jsonSearches: Array<
    [string, (args: Record<string, unknown>) => FileTrackingAction | null]
  > = [
    [
      "call read_file",
      (args) =>
        typeof args.path === "string"
          ? {
              kind: "touch" as const,
              path: stripReadSliceSuffix(args.path),
              operation: "read" as const,
            }
          : null,
    ],
    [
      "call apply_edits",
      (args) =>
        typeof args.path === "string"
          ? { kind: "touch" as const, path: args.path, operation: "edit" as const }
          : null,
    ],
    ["call file_actions", (args) => extractFileActionsFromJson(args)],
  ];

  // Per-line: each line independently (covers >99% of real input where
  // JSON objects are single-line).
  for (const line of normalized.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;
    for (const [prefix, build] of jsonSearches) {
      const args = extractJsonObject(trimmedLine, prefix);
      if (args) {
        const action = build(args);
        if (action) actions.push(action);
      }
    }
  }

  // Full-string fallback: search the entire normalized input for
  // patterns that may span lines (multi-line JSON objects). Only
  // add actions not already captured by the per-line scan.
  for (const [prefix, build] of jsonSearches) {
    const args = extractJsonObjectAnywhere(normalized, prefix);
    if (args) {
      const action = build(args);
      if (action && !actionAlreadyCaptured(actions, action)) {
        actions.push(action);
      }
    }
  }

  // Also scan for CLI-style patterns (on the full string, not per-line).
  if (commandStartsWith(normalized, "apply_edits")) {
    const targetPath = extractCliNamedArg(normalized, "path");
    if (targetPath) {
      actions.push({ kind: "touch", path: targetPath, operation: "edit" });
    }
  }

  if (commandStartsWith(normalized, "file_actions")) {
    const action = extractCliNamedArg(normalized, "action");
    const targetPath = extractCliNamedArg(normalized, "path");
    const newPath = extractCliNamedArg(normalized, "new_path");
    if (action === "create" && targetPath) {
      actions.push({ kind: "touch", path: targetPath, operation: "write" });
    }
    if (action === "delete" && targetPath) {
      actions.push({ kind: "touch", path: targetPath, operation: "delete" });
    }
    if (action === "move" && targetPath && newPath) {
      actions.push({ kind: "move", from: targetPath, to: newPath });
    }
  }

  for (const { words: command } of shellSegments(normalized)) {
    if (command[0] !== "file") {
      continue;
    }

    if (command[1] === "delete") {
      for (const operand of extractShellOperands(command.slice(2))) {
        actions.push({ kind: "touch", path: operand, operation: "delete" });
      }
      continue;
    }

    if (command[1] === "move") {
      const operands = extractShellOperands(command.slice(2));
      if (operands.length === 2) {
        actions.push({ kind: "move", from: operands[0], to: operands[1] });
      }
    }
  }

  const readPath = extractReadPathFromCliCommand(normalized);
  if (readPath) {
    actions.push({ kind: "touch", path: readPath, operation: "read" });
  }

  return actions;
}

const PATH_TOOLS = new Map<string, FileTouchOperation>([
  ["read", "read"],
  ["Read", "read"],
  ["read_file", "read"],
  ["view", "read"],
  ["View", "read"],
  ["edit", "edit"],
  ["Edit", "edit"],
  ["MultiEdit", "edit"],
  ["edit_file", "edit"],
  ["write", "write"],
  ["Write", "write"],
  ["write_file", "write"],
]);

function getTrackedToolActions(name: string, args: Record<string, unknown>): FileTrackingAction[] {
  const pathLikeArg = firstDefinedString(args.path, args.file_path, args.filePath, args.file);
  const operation = PATH_TOOLS.get(name);
  if (operation && pathLikeArg) {
    const cleaned = pathLikeArg
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2")
      .replace(/(?:#L\d+(?:C\d+)?|:\d+(?:[:-]\d+)?)$/i, "");
    // Pi native paths accept @ references and home-relative operands.
    const operand = /^(read|write|edit)$/.test(name) ? cleaned.replace(/^@/, "") : cleaned;
    return [
      {
        kind: "touch",
        path: operand.startsWith("~/") ? path.join(homedir(), operand.slice(2)) : operand,
        operation,
      },
    ];
  }

  if (name === "rp") {
    const rpCall = typeof args.call === "string" ? args.call : null;
    const rpArgs =
      args.args && typeof args.args === "object" && !Array.isArray(args.args)
        ? (args.args as Record<string, unknown>)
        : null;
    if (!rpCall || !rpArgs) {
      return [];
    }

    if (rpCall === "read_file" && typeof rpArgs.path === "string") {
      return [{ kind: "touch", path: rpArgs.path, operation: "read" }];
    }

    if (rpCall === "apply_edits" && typeof rpArgs.path === "string") {
      return [{ kind: "touch", path: rpArgs.path, operation: "edit" }];
    }

    if (rpCall === "file_actions") {
      const action = typeof rpArgs.action === "string" ? rpArgs.action : "";
      if (action === "create" && typeof rpArgs.path === "string") {
        return [{ kind: "touch", path: rpArgs.path, operation: "write" }];
      }
      if (action === "delete" && typeof rpArgs.path === "string") {
        return [{ kind: "touch", path: rpArgs.path, operation: "delete" }];
      }
      if (
        action === "move" &&
        typeof rpArgs.path === "string" &&
        typeof rpArgs.new_path === "string"
      ) {
        return [{ kind: "move", from: rpArgs.path, to: rpArgs.new_path }];
      }
    }
  }

  if (name === "rp_exec") {
    const cmd = typeof args.cmd === "string" ? args.cmd : "";
    return parseRpExecActions(cmd);
  }

  if (name === "bash") {
    const command = typeof args.command === "string" ? args.command : "";
    return parseBashActions(command);
  }

  return [];
}

// ── blackhole addition: result-text path recovery ─────────────────

/**
 * Anchor-based edit tools (pi-hashline-edit-pro `replace`/`insert`) carry no
 * path in their arguments — the file is resolved from the anchor internally.
 * The tool result text is the only place the resolved path appears, in one of
 * these shapes (verified against real sessions):
 *   "Successfully replaced in /abs/path.ts. Added 1 line(s), removed 1 line(s)."
 *   "Successfully replaced 3 block(s) in src/x.ts."
 *   "Successfully wrote 18601 bytes to tests/x.ts"
 *   "No changes made to src/x.ts."  (handled by the no-op filter)
 */
const RESULT_TOUCH_PATTERNS: Array<{ re: RegExp; op: FileTouchOperation }> = [
  {
    re: /^Successfully replaced (?:\d+ block\(s\) )?in (.+?)(?:\. Added |\.?$)/m,
    op: "edit",
  },
  {
    re: /^Successfully inserted[^\n]*?\bin (.+?)(?:\. Added |\.?$)/m,
    op: "edit",
  },
  {
    re: /^Successfully wrote (?:\d+ bytes )?to (.+?)\.?$/m,
    op: "write",
  },
];

/** Mutating-tool name guard so bash/build output can't trigger the fallback. */
const RESULT_FALLBACK_TOOL_RE =
  /(edit|replace|insert|patch|apply|write|save|update|create|remove|delete)/i;

function extractTouchActionsFromResultText(toolName: string, text: string): FileTrackingAction[] {
  if (!RESULT_FALLBACK_TOOL_RE.test(toolName)) {
    return [];
  }

  for (const { re, op } of RESULT_TOUCH_PATTERNS) {
    const match = text.match(re);
    if (match?.[1]) {
      return [{ kind: "touch", path: match[1], operation: op }];
    }
  }

  return [];
}

/**
 * No-op edit detection — extended with the real-world pi / hashline result
 * shapes ("No changes made to <path>.", "Classification: noop").
 */
const NOOP_EDIT_RE =
  /applied:\s*0|no changes applied|no changes made|nothing to (?:do|change)|classification:\s*noop/i;

/** Collect only successful actions. Unlike a direct call, a nested call
 * carries its own status on the result; even a failing parent can have
 * completed real edits before throwing. */
export function collectBlockTouches(
  blocks: NormalizedBlock[],
  cwd?: string | null,
  messages?: Message[],
): FilesTouchedEntry[] {
  const { byResult } = pairToolCalls(blocks);
  const actions: { action: FileTrackingAction; timestamp: number }[] = [];
  for (const [index, b] of blocks.entries()) {
    if (b.kind !== "bash" && b.kind !== "tool_result") continue;
    const timestamp =
      (b.sourceIndex != null ? messages?.[b.sourceIndex]?.timestamp : undefined) ?? index;
    const add = (items: FileTrackingAction[]) => {
      for (const action of items) actions.push({ action, timestamp });
    };
    if (b.kind === "bash") {
      if (b.exitCode === 0) add(parseBashActions(b.command));
      continue;
    }
    for (const nested of b.nestedCalls?.calls ?? []) {
      if (nested.status === "ok" && nested.arguments)
        add(getTrackedToolActions(nested.name, nested.arguments));
    }
    const call = byResult.get(b);
    if (!call || b.isError) continue;
    const items = getTrackedToolActions(call.name, call.args);
    const noop = RESULT_FALLBACK_TOOL_RE.test(call.name) && NOOP_EDIT_RE.test(b.text);
    if (noop) continue;
    add(items.length ? items : extractTouchActionsFromResultText(call.name, b.text));
  }

  const currentRoot = getCurrentRootInfo(cwd);
  const rootMappings = buildRootMappings(
    actions.flatMap(({ action }) =>
      action.kind === "move" ? [action.from, action.to] : [action.path],
    ),
    currentRoot,
  );
  const canonical = (p: string) => canonicalPath(p, rootMappings, currentRoot);
  const merged = new Map<string, FilesTouchedEntry>();
  // Apply redirects in event order: writing the old name after a move
  // creates a separate file, not another operation on the destination.
  for (const { action, timestamp } of actions) {
    const target = canonical(action.kind === "move" ? action.to : action.path);
    if (!target) continue;
    const operation = action.kind === "move" ? "move" : action.operation;
    const existing = merged.get(target);
    const operations =
      existing && existing.lastOperation !== "delete"
        ? existing.operations
        : new Set<FileTouchOperation>();
    if (action.kind === "move") {
      const from = canonical(action.from);
      for (const op of merged.get(from)?.operations ?? []) operations.add(op);
      merged.delete(from);
    }
    operations.add(operation);
    merged.set(target, {
      path: target,
      operations,
      lastOperation: operation,
      lastTimestamp: timestamp,
    });
  }
  return [...merged.values()].sort((a, b) => b.lastTimestamp - a.lastTimestamp);
}

/** Retain pre-conversion bashExecution data. Avoid copying or sanitizing
 * large read/bash outputs and inherited user prompts just to track files. */
export function collectFilesTouched(messages: Message[], cwd?: string | null): FilesTouchedEntry[] {
  const blocks: NormalizedBlock[] = [];
  messages.forEach((msg, index) => {
    if (msg.role === "user") {
      blocks.push({ kind: "user", text: "" });
    } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === "toolCall")
          blocks.push({
            kind: "tool_call",
            name: part.name,
            args: part.arguments ?? {},
            toolCallId: toolIdentity(part),
          });
      }
    } else if (msg.role === "toolResult") {
      blocks.push({
        kind: "tool_result",
        name: msg.toolName,
        toolCallId: toolIdentity(msg),
        isError: msg.isError,
        text: RESULT_FALLBACK_TOOL_RE.test(msg.toolName) ? textOf(msg.content) : "",
        nestedCalls: nestedToolCalls(msg),
        sourceIndex: index,
      });
    } else if ((msg as { role: string }).role === "bashExecution") {
      const shell = msg as unknown as { command?: unknown; exitCode?: number; cancelled?: boolean };
      if (!shell.cancelled && typeof shell.command === "string")
        blocks.push({
          kind: "bash",
          command: shell.command,
          output: "",
          exitCode: shell.exitCode,
          sourceIndex: index,
        });
    }
  });
  return collectBlockTouches(blocks, cwd, messages);
}
