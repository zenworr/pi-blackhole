import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { assistantText, userMsg } from "./vcc-fixtures.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sessionLines from "../src/core/session-lines.js";
import { expandEntryFileDetailed } from "../src/core/drill-down.js";
import { buildGlobalIndexById, loadGlobalIndexById } from "../src/core/global-indices.js";
import { mergeExpandedIntoSearchResults } from "../src/tools/recall.js";
import { clearSessionCache, loadAllMessages } from "../src/core/load-messages.js";

const timestamp = "2026-01-03T00:00:00.000Z";
const message = (id: string, parentId: string | null, content = id) => ({
  type: "message",
  id,
  parentId,
  timestamp,
  message: { role: "user", content, timestamp: Date.parse(timestamp) },
});
const header = (id: string, parentSession?: string) => ({
  type: "session",
  id,
  parentSession,
  timestamp,
  version: 3,
  cwd: tmpdir(),
});
const save = (path: string, entries: unknown[]) =>
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
const root = message("root", null);
const constraint = message("safe", "root", "never publish");
const inherited = {
  type: "compaction",
  id: "compact",
  parentId: "safe",
  timestamp,
  firstKeptEntryId: "safe",
  summary: "never publish (#5)",
  tokensBefore: 123,
};
const tail = message("tail", "compact");
const childEntries = [
  root,
  constraint,
  inherited,
  tail,
  message("a", "tail"),
  message("b", "a"),
  message("c", "b", "unrelated"),
];
let dir: string;
let source: string;
let fork: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bh-fork-"));
  source = join(dir, "source.jsonl");
  fork = join(dir, "fork.jsonl");
  save(source, [
    header("original"),
    root,
    ...[1, 2, 3, 4].map((n) => message(String(n), "root")),
    constraint,
    inherited,
    message("removed", "compact"),
  ]);
  save(fork, [header("child", source), ...childEntries]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearSessionCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("ordinary sessions with parentSession", () => {
  function worker(sameMillisecond: boolean) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(timestamp));
    const manager = SessionManager.create(dir, dir, { parentSession: source });
    if (sameMillisecond) manager.appendSessionInfo("worker#1a2b3c4d");
    else vi.setSystemTime(Date.parse(timestamp) + 1);
    const first = manager.appendMessage(userMsg("worker instruction"));
    manager.appendMessage(assistantText("worker result"));
    const file = manager.getSessionFile();
    if (!file) throw new Error("missing worker session file");
    return { manager, file, first };
  }
  it.each([false, true])("does not open a worker's parent (same millisecond: %s)", (same) => {
    const { manager, file } = worker(same);
    const scan = vi.spyOn(sessionLines, "scanSessionEntries");
    loadAllMessages(file, false);
    buildGlobalIndexById(manager.getEntries(), manager.getHeader());
    loadGlobalIndexById(file);
    expect(scan.mock.calls.map(([path]) => path)).toEqual([file, file]);
  });
  it.each([false, true])("keeps compact and recall positions (same millisecond: %s)", (same) => {
    const { manager, file, first } = worker(same);
    const compact = buildGlobalIndexById(manager.getEntries(), manager.getHeader());
    expect([
      compact.get(first),
      ...loadAllMessages(file, false).rendered.map((e) => e.index),
    ]).toEqual([0, 0, 1]);
  });
  it("stops ancestry at the worker when a real fork copies worker session_info", () => {
    const { manager, first } = worker(true);
    manager.branch(first);
    const kept = manager.appendMessage(assistantText("preserved result"));
    vi.setSystemTime(Date.parse(timestamp) + 5);
    const child = manager.createBranchedSession(kept);
    if (!child) throw new Error("missing fork");
    vi.setSystemTime(Date.parse(timestamp) + 10);
    const nested = manager.createBranchedSession(kept);
    if (!nested) throw new Error("missing nested fork");
    const scan = vi.spyOn(sessionLines, "scanSessionEntries");
    const rendered = loadAllMessages(nested, false).rendered;
    expect({
      numbers: rendered.map((e) => e.index),
      openedAncestor: scan.mock.calls.some(([file]) => file === source),
    }).toEqual({ numbers: [0, 2], openedAncestor: false });
  });
});

describe("forked session numeric references", () => {
  it("keeps a real Pi branch's #5 after a fork and enough appends to occupy offset 5", () => {
    const manager = SessionManager.create(dir, dir);
    manager.appendMessage(userMsg("first"));
    const branch = manager.appendMessage(assistantText("yes"));
    manager.appendMessage(userMsg("abandoned"));
    manager.appendMessage(assistantText("also abandoned"));
    manager.appendMessage(userMsg("another abandoned message"));
    manager.branch(branch);
    const safe = manager.appendMessage(userMsg("constraint from parent"));
    const summary = manager.appendCompaction("constraint (#5)", safe, 123);
    const path = manager.createBranchedSession(summary);
    if (!path) throw new Error("fork not persisted");
    manager.appendMessage(assistantText("a"));
    manager.appendMessage(userMsg("b"));
    manager.appendMessage(assistantText("wrong text at local offset 5"));
    expect(expandEntryFileDetailed(path, 5, "text").text).toContain("constraint from parent");
  });
  it("skips hashing nonmatching parent entry IDs", () => {
    const serialize = vi.spyOn(JSON, "stringify");
    loadGlobalIndexById(fork);
    expect(
      serialize.mock.calls.some(([value]) => Array.isArray(value) && value[0] === "removed"),
    ).toBe(false);
  });
  it("keeps inherited summary citations in the in-memory compaction map", () => {
    expect(buildGlobalIndexById(childEntries, header("child", source)).get("safe")).toBe(5);
  });
  it("keeps the same number in the persisted fallback", () => {
    expect(loadGlobalIndexById(fork)?.get("safe")).toBe(5);
  });
  it("does not search omitted branches or renumber the lineage subset", () => {
    const { rendered } = loadAllMessages(fork, false, new Set(["safe", "removed", "1"]));
    expect(rendered.map((e) => [e.id, e.index])).toEqual([["safe", 5]]);
  });
  it("drills down to the original message rather than physical offset 5", () => {
    expect(expandEntryFileDetailed(fork, 5, "text").text).toContain("never publish");
  });
  it.each([1, 6])("does not reuse dropped reference #%i", (index) => {
    expect(expandEntryFileDetailed(fork, index, "text").text).toContain("not found");
  });
  it("merges expanded fork hits in transcript order, not numeric hash order", () => {
    const first = { id: "a", index: Number.MAX_SAFE_INTEGER, summary: "one", role: "user" };
    const second = { id: "b", index: 2 ** 52, summary: "two", role: "user" };
    const combined = mergeExpandedIntoSearchResults(
      [{ ...second, matchCount: 1, snippet: "two" }],
      [first],
      [first, second],
    );
    expect(combined.map((hit) => hit.id)).toEqual(["a", "b"]);
  });
  it("keeps tail numbers across parent appends and another fork with a gap", () => {
    const sibling = message("abandoned", "tail");
    save(fork, [
      header("child", source),
      ...childEntries.slice(0, 4),
      sibling,
      ...childEntries.slice(4),
    ]);
    const index = loadGlobalIndexById(fork)?.get("c");
    if (index === undefined) throw new Error("missing tail");
    appendFileSync(source, JSON.stringify(message("extra", "removed")) + "\n");
    const nested = join(dir, "nested.jsonl");
    save(nested, [header("nested", fork), ...childEntries, message("last", "c")]);
    expect(expandEntryFileDetailed(nested, index, "text").text).toContain("unrelated");
  });
  it("retains the fork-local numeric ID when the original file disappears", () => {
    const index = loadGlobalIndexById(fork)?.get("tail");
    if (index === undefined) throw new Error("missing tail");
    rmSync(source);
    expect(expandEntryFileDetailed(fork, index, "text").text).toContain("tail");
  });
  it("does not assign an ambiguous number even with a lineage filter", () => {
    save(fork, [header("child", source), root, constraint, tail, tail]);
    expect(loadAllMessages(fork, false, new Set(["tail"])).entryIds).toEqual([]);
  });
  it("preserves root references through a second fork", () => {
    const nested = join(dir, "nested.jsonl");
    save(nested, [header("nested", fork), ...childEntries]);
    expect(loadGlobalIndexById(nested)?.get("safe")).toBe(5);
  });
  it.each(["missing", "cyclic", "unrelated", "malformed"])(
    "does not silently rebind #5 with %s ancestry",
    (kind) => {
      if (kind === "missing") rmSync(source);
      if (kind === "cyclic") save(source, [header("original", fork), ...childEntries]);
      if (kind === "unrelated")
        save(source, [
          header("other"),
          message("root", null, "different"),
          ...childEntries.slice(1),
        ]);
      if (kind === "malformed")
        writeFileSync(
          source,
          JSON.stringify(header("original")) +
            "\n{invalid\n" +
            childEntries.map((e) => JSON.stringify(e)).join("\n"),
        );
      expect(expandEntryFileDetailed(fork, 5, "text").text).toContain("not found");
    },
  );
  it("does not reuse unfiltered cache for an empty lineage", () => {
    loadAllMessages(fork, false);
    expect(loadAllMessages(fork, false, new Set()).entryIds).toEqual([]);
  });
});
