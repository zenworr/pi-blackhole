import { createHash } from "node:crypto";
import type { NormalizedBlock, NestedToolCalls } from "../types.js";
import { clip } from "../core/content.js";
import { SENSITIVE } from "../core/sanitize.js";
import { pairToolCalls } from "./tool-evidence.js";

// Only cite observed results. In particular a successful tool transport, nested
// operation and deployment are different events. Never infer the next one.
export function nestedSummary(nested: NestedToolCalls): string {
  const counts = new Map<string, number>();
  // Aggregating by name alone loses which of two parallel checks failed.
  const mixed = new Set<string>();
  const first = new Map<string, string>();
  for (const { name, status } of nested.calls) {
    if (first.has(name) && first.get(name) !== status) mixed.add(name);
    first.set(name, status);
  }
  for (const call of nested.calls) {
    const target = call.name === "bash" ? call.arguments?.command : call.arguments?.path;
    const label =
      mixed.has(call.name) && typeof target === "string" && !SENSITIVE.test(target)
        ? " " + JSON.stringify(clip(target.replace(/\s+/gu, " "), 55))
        : "";
    const key = `${clip(call.name, 50)}${label}: ${call.status}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ranked = [...counts].sort(
    ([a], [b]) => Number(a.endsWith(": ok")) - Number(b.endsWith(": ok")),
  );
  const items = ranked.slice(0, 6).map(([k, v]) => (v === 1 ? k : `${k} ×${v}`));
  if (counts.size > items.length || !nested.complete) items.push("partial list");
  return items.join("; ");
}

// Don't turn retrieved content, memory or private account data into status reports.
const isPayloadSource = (name: string) =>
  SENSITIVE.test(name) ||
  /(?:^|[^a-z])(?:read|files?|recall|search|fetch|grep|memory|auth|credentials?|vault|login|ask|agents?|otp|pin|notes?|messages?|mail)(?:[^a-z]|$)/i.test(
    name.replace(/([a-z])([A-Z])/g, "$1_$2"),
  );

// A failed batch can still contain the body of a successful read. Never
// quote this opaque mixture, even as the error in the brief transcript.
export function opaqueBatch(nested?: NestedToolCalls): boolean {
  return !!nested && (!nested.complete || nested.calls.some((c) => isPayloadSource(c.name)));
}

// Do not replay arbitrary successful tool payloads (file contents, search
// responses, etc.). For shell output keep short status lines, not log dumps.
const RESULT =
  /\b(?:pass(?:ed)?|fails?|failed|failure|errors?|timeout|timed out|denied|refused|missing|skipped|succeeded|completed?|ready|published|uploaded|deployed|queued|pending|blocked|cancelled|created|saved|verified|updated|receipt|exit code)\b|成功|失败|通过|错误/iu;
// A successful call can report a failed check or return the measurement the
// user asked for. Keep short plain reports, not serialized objects or logs.
function shortReport(body: string, allowMeasurement: boolean): string {
  if (!body || body.length > 175) return "";
  body = body.trim();
  if (SENSITIVE.test(body) || /[\n\r{}<>[\]@]|:\/\/|\d{7}|[\w+-]{28}/.test(body)) return "";
  const status =
    /\b(?:(?:un)?(?:changed|available)|online|offline|active|inactive|successful|approved|rejected|valid|invalid)\b/i;
  // A number in free prose is not a measurement. Accept a compact counter,
  // a labelled timestamp/value, or a quantity with explicit units.
  const measured =
    allowMeasurement &&
    (/^\d{1,5}\s+\p{L}+(?:\s+\p{L}+){0,3}[.]?$/u.test(body) ||
      /^[\p{L} _.-]{1,36}[:=]\s*(?:\p{L}+ )?\d{1,6}(?:[.:]\d{1,6})?(?:\s*[\p{L}%]+)?(?:;\s*[\p{L} _.-]{1,36}[:=]\s*\d{1,6})*$/u.test(
        body,
      ) ||
      /\b\d{1,6}(?:\.\d+)?\s*(?:[µmun]?s|[kmgti]*b|hz|rpm|kg|km|cm|mm|%)(?!\p{L})/iu.test(body));
  return RESULT.test(body) || status.test(body) || measured ? body.replace(/\s+/gu, " ") : "";
}

// Only a symbolic target, never a dump of arbitrary arguments or free text.
function targetLabel(args?: Record<string, unknown>): string | undefined {
  const ref = args?.target ?? args?.ref ?? args?.revision ?? args?.rev ?? args?.version;
  return typeof ref === "string" && /^[\w.-]{1,24}$/.test(ref) ? ref : undefined;
}

const noise =
  /^(?:\(no output\)|Traceback \(most recent call last\):|Script failed|[{}[\]]|total \d+|bun test v\S+.*)$/i;
function excerpt(output: string, failed: boolean, revision: boolean, sharedShell: boolean): string {
  const bounded =
    output.length > 8192 ? output.slice(0, 4096) + "\n" + output.slice(-4096) : output;
  // A secret field name can label a whole table, not just its header.
  // Only discard single, self-contained KEY=value records independently.
  const lines = bounded
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !noise.test(l) && !(SENSITIVE.test(l) && /^[\w.-]+=\S+$/.test(l)));
  if (lines.some((line) => SENSITIVE.test(line))) return "";
  const selected = lines.filter((l) => RESULT.test(l) || (revision && /^[a-f\d]{7,40}$/i.test(l)));
  // Shell messages are deliberately shared by the user. Keep short evidence
  // as attributed output, not as claims by the user. A failed command's first
  // diagnostic is often more informative than the final generic exit line.
  if (bounded.length <= 175 && !SENSITIVE.test(bounded)) {
    // Keep headings with short measurement tables. A single status line
    // without the column labels or sibling rows can reverse the conclusion.
    const table =
      lines.length >= 3 &&
      lines.every((l) => /\t| {2,}/.test(l)) &&
      lines.slice(1).every((l) => /\d/.test(l));
    if (sharedShell || failed || table) return lines.join(" · ");
  }
  const useful =
    (failed || sharedShell) && lines.length
      ? [lines[0], ...(lines.length > 1 ? [lines[1]] : []), ...selected.slice(-1)]
      : selected.slice(-2);
  const text = [...new Set(useful)].join(" · ").replace(/\s+/gu, " ");
  return text.length > 175 ? clip(text, 174) + "…" : text;
}

const MAX_OUTCOMES = 8;
export interface Outcome {
  line: string;
  evidence: boolean;
  failedCommand?: string;
}

// Apply the same selection to fresh events and previously saved records. Always
// keep the most recent result, including a quiet success after noisy failures.
export function selectOutcomes(all: Outcome[]): Outcome[] {
  if (all.length <= MAX_OUTCOMES) return all;
  const keep = new Set([all.at(-1)!]);
  for (const signalOnly of [true, false]) {
    for (let i = all.length - 1; i >= 0 && keep.size < MAX_OUTCOMES; i--) {
      if (!signalOnly || all[i].evidence) keep.add(all[i]);
    }
  }
  return all.filter((e) => keep.has(e));
}

export function extractOutcomes(blocks: NormalizedBlock[], prior: Outcome[] = []): Outcome[] {
  const { byResult } = pairToolCalls(blocks);
  const events = new Map<string, Outcome>();
  const failedCommands = new Set(
    prior.flatMap((event) => (event.failedCommand ? [event.failedCommand] : [])),
  );
  for (const b of blocks) {
    if (b.kind !== "tool_result" && b.kind !== "bash") continue;
    const call = b.kind === "tool_result" ? byResult.get(b) : undefined;
    const name = b.kind === "bash" ? "shell" : b.name;
    // Legacy/imported tool results may lack a tool name. Attribute nothing.
    if (typeof name !== "string" || !name.trim()) continue;
    const bash = name === "bash" || b.kind === "bash";
    const cmd = b.kind === "bash" ? b.command : call?.args?.command;
    const path = call?.args?.path;
    const nested = b.kind === "tool_result" && b.nestedCalls ? nestedSummary(b.nestedCalls) : "";
    const failure = b.kind === "bash" ? b.exitCode !== undefined && b.exitCode !== 0 : b.isError;
    const body = b.kind === "bash" ? b.output : opaqueBatch(b.nestedCalls) ? "" : b.text;
    const revision = typeof cmd === "string" && /\bgit\b[^\n]*\brev-parse\b/.test(cmd);
    const partial = b.kind === "tool_result" && b.nestedCalls?.calls.some((c) => c.status !== "ok");
    const mutation = name === "write" || name === "edit";
    const report =
      !failure &&
      !mutation &&
      !isPayloadSource(name) &&
      (bash || (call && (name !== "codemode" || partial)))
        ? shortReport(body, !bash && !nested)
        : "";
    // Reads have their own bounded file list and errors in the brief. Skipping
    // them here prevents navigation from pushing out changes and verifications.
    if (!bash && !nested && !mutation && !report && (!failure || name === "read")) continue;
    const quote =
      report || (bash || failure ? excerpt(body, !!failure, revision, b.kind === "bash") : "");
    const target = bash
      ? cmd
      : (path ??
        ((report || failure) && !isPayloadSource(name) ? targetLabel(call?.args) : undefined));
    const label =
      typeof target === "string" && !SENSITIVE.test(target)
        ? clip(target.trim().replace(/\s+/gu, " "), 84)
        : "";
    const status =
      b.kind === "bash"
        ? b.exitCode === undefined
          ? "exit unknown"
          : `exit ${b.exitCode}`
        : failure
          ? "error"
          : "ok";
    const ref = b.sourceIndex == null ? "" : ` (#${b.sourceIndex})`;
    const detail = [
      label ? `${name} ${JSON.stringify(label)}` : name,
      status,
      nested,
      quote && JSON.stringify(quote),
    ]
      .filter(Boolean)
      .join(" · ");
    // Match exact commands across cuts without persisting command bodies.
    const fingerprint =
      bash && label && typeof cmd === "string" && (failure || failedCommands.size)
        ? createHash("sha256").update(cmd).digest("hex")
        : undefined;
    if (fingerprint && failure) failedCommands.add(fingerprint);
    events.delete(detail);
    events.set(detail, {
      line: detail + ref,
      ...(failure && fingerprint ? { failedCommand: fingerprint } : {}),
      evidence:
        !!quote ||
        (fingerprint !== undefined && failedCommands.has(fingerprint)) ||
        !!failure ||
        !!partial,
    });
  }
  return selectOutcomes([...events.values()]);
}
