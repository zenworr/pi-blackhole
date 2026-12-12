import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, appendFileSync, utimesSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAsync, closeIfIdle } from "../src/tools/recall-client.js";
import { history } from "../src/tools/recall-history.js";
import * as lines from "../src/core/session-lines.js";
import { capRecallBlocks } from "../src/core/recall-budget.js";
import { registerRecallTool } from "../src/tools/recall.js";

let dir: string;
let file: string;
const row = (id: string, content: string) =>
  JSON.stringify({ type: "message", id, message: { role: "user", content } }) + "\n";
const session = () => {
  const on = vi.fn();
  const registerTool = vi.fn();
  const pi = { registerTool, on };
  registerRecallTool(pi);
  const tool = registerTool.mock.calls[0][0];
  return {
    execute: (params: Record<string, unknown>, sessionManager: object) =>
      tool.execute("id", params, new AbortController().signal, undefined, { sessionManager }),
    shutdown: () =>
      on.mock.calls.find(([event]) => event === "session_shutdown")?.[1]({ reason: "reload" }),
    async run(query: string, ids = ["a"], signal?: AbortSignal, extra: unknown[] = []) {
      const sessionManager = {
        getSessionFile: () => file,
        getBranch: () => [...ids.map((id) => ({ id })), ...extra],
      };
      const result = await tool.execute("id", { query }, signal, undefined, { sessionManager });
      return result.content[0].text;
    },
  };
};
let tool: ReturnType<typeof session>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "recall-worker-"));
  file = join(dir, "history.jsonl");
  writeFileSync(file, row("a", "original"));
  tool = session();
});
afterEach(async () => {
  await tool.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

const header = (id: string) => JSON.stringify({ type: "session", id, version: 3 }) + "\n";
const manager = (id: string) => ({
  getSessionFile: () => file,
  getSessionId: () => id,
  getBranch: () => [{ id: "a" }],
});

it.each([{ query: "#0" }, { query: "#0:text" }, { scope: "all", query: "replacement" }])(
  "refuses a session replaced while queued: %o",
  async (params) => {
    writeFileSync(file, header("original") + row("a", "original"));
    const active = tool.run("#0");
    const queued = tool.execute(params, manager("original"));
    writeFileSync(file, header("different") + row("a", "replacement"));
    const [, reply] = await Promise.allSettled([active, queued]);
    expect(reply).toMatchObject({
      status: "rejected",
      reason: { message: expect.stringMatching(/session changed/i) },
    });
  },
);

it.each(["append", "replace", "continuous"])(
  "handles %s during a scan with one bounded rescan",
  (change) => {
    writeFileSync(file, header("one") + row("a", "original"));
    const scan = lines.scanSessionLines;
    let calls = 0;
    const hook = vi.spyOn(lines, "scanSessionLines").mockImplementation((path, fn) => {
      calls++;
      const missing = scan(path, fn);
      if (calls === 1 || change === "continuous") {
        if (change === "replace") writeFileSync(file, header("two") + row("a", "replacement"));
        else appendFileSync(file, row("b", "appended"));
      }
      return missing;
    });
    try {
      const read = () => history({ sessionFile: file, sessionId: "one" }).entryIds;
      if (change === "append") expect(read()).toEqual(["a", "b"]);
      else expect(read).toThrow(/session changed/i);
      expect(calls).toBe(2);
    } finally {
      hook.mockRestore();
    }
  },
);

it("rechecks the session after the worker finishes, before delivery", async () => {
  writeFileSync(file, header("original") + row("a", "original"));
  const real = fsPromises.stat;
  const check = vi.spyOn(fsPromises, "stat").mockImplementationOnce((path, opts) => {
    writeFileSync(file, header("different") + row("a", "replacement"));
    return real(path, opts);
  });
  try {
    await expect(tool.execute({ query: "#0" }, manager("original"))).rejects.toThrow(
      /session changed/i,
    );
    expect(check).toHaveBeenCalled();
  } finally {
    check.mockRestore();
  }
});

it("refuses a malformed header followed by a misleading matching record", async () => {
  writeFileSync(file, "not-json\n" + header("original") + row("a", "replacement"));
  await expect(tool.execute({ query: "#0" }, manager("original"))).rejects.toThrow(
    /session changed/i,
  );
});

it("checks session identity on warm observation index mappings", async () => {
  writeFileSync(file, header("original") + row("a", "original"));
  await tool.execute({ query: "#0" }, manager("original"));
  await expect(
    runAsync(
      { sessionFile: file, sessionId: "other", sourceIds: ["a"], maxChars: 48000, params: {} },
      new AbortController().signal,
    ),
  ).rejects.toThrow(/session changed/i);
});

it("caps the actual worker reply in aggregate, retaining exact omissions and even omitted related IDs", async () => {
  const ids = Array.from({ length: 320 }, (_, i) => "id" + i);
  const text = "x".repeat(8000);
  writeFileSync(file, header("large") + ids.map((id) => row(id, text)).join(""));
  try {
    const reply = await runAsync(
      {
        sessionFile: file,
        sessionId: "large",
        maxChars: 48000,
        params: { expand: ids.map((_, i) => i) },
        relatedIds: new Set(["id319"]),
      },
      new AbortController().signal,
    );
    expect(JSON.stringify(reply).length).toBeLessThan(49_000);
    if (typeof reply === "string") throw Error("expected related entries");
    expect(reply.ids).toContain("id319");
    const tailBlocks = ["related"];
    const expected = capRecallBlocks({
      header: "Session history (320 entries):",
      budget: 48000,
      entryBlocks: ids.map((_, i) => "#" + i + " [user] " + text),
      tailBlocks,
      continuation: "Use expand:[N] individually, or #N:text / #N:path to page a specific entry",
    });
    expect(capRecallBlocks({ ...reply.blocks, tailBlocks })).toEqual(expected);
  } finally {
    await closeIfIdle();
  }
});

it("does not send a second budget of IDs when related references cannot fit beside kept entries", async () => {
  const ids = Array.from({ length: 320 }, (_, i) => "id" + String(i).padStart(48, "0"));
  writeFileSync(file, header("large") + ids.map((id) => row(id, "x".repeat(8000))).join(""));
  try {
    const reply = await runAsync(
      {
        sessionFile: file,
        sessionId: "large",
        maxChars: 48000,
        params: { expand: ids.map((_, i) => i) },
        relatedIds: new Set(ids),
      },
      new AbortController().signal,
    );
    expect(JSON.stringify(reply).length).toBeLessThan(49000);
    expect(reply).toContain("315 of 320 entries omitted");
  } finally {
    await closeIfIdle();
  }
});

it("shares immutable dispatch snapshots during a burst but not between branches", async () => {
  writeFileSync(file, header("one") + row("a", "first") + row("b", "second"));
  let leaf = { id: "a" };
  const getBranch = vi.fn(() => [leaf]);
  const sm = { ...manager("one"), getBranch, getLeafEntry: () => leaf };
  const calls = Array.from({ length: 64 }, () => tool.execute({ query: "#0" }, sm));
  leaf = { id: "b" };
  const other = tool.execute({ query: "#0" }, sm);
  const replies = await Promise.all(calls);
  expect(replies.every((r) => r.content[0].text.includes("first"))).toBe(true);
  expect((await other).content[0].text).toContain("outside active lineage");
  expect(getBranch).toHaveBeenCalledTimes(2);
});

it("runs the actual scan off the calling thread, not just behind an async signature", async () => {
  const tick = vi.fn();
  const timer = setInterval(tick, 1);
  try {
    writeFileSync(file, row("a", "searchable word ".repeat(200_000)));
    expect(await tool.run("searchable")).toContain("#0 [user]");
    expect(tick).toHaveBeenCalled();
  } finally {
    clearInterval(timer);
  }
});
it("aborts a running query without losing another owner's queued call", async () => {
  const other = session();
  try {
    const controller = new AbortController();
    const running = tool.run("original", ["a"], controller.signal);
    const queued = other.run("#0");
    controller.abort();
    const [result, sibling] = await Promise.allSettled([running, queued]);
    expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
    expect(sibling).toMatchObject({
      status: "fulfilled",
      value: expect.stringContaining("original"),
    });
  } finally {
    await other.shutdown();
  }
});
it("cancels a queued call without interrupting the active search", async () => {
  const controller = new AbortController();
  const active = tool.run("#0");
  const queued = tool.run("#0:text", ["a"], controller.signal);
  controller.abort();
  const [a, b] = await Promise.allSettled([active, queued]);
  expect(a).toMatchObject({ status: "fulfilled", value: expect.stringContaining("original") });
  expect(b).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
});

it("does not mix replies or branch filters under concurrent calls", async () => {
  writeFileSync(file, Array.from({ length: 64 }, (_, i) => row(String(i), "item-" + i)).join(""));
  const calls = Array.from({ length: 64 }, (_, i) =>
    tool.run("item", [String(i)], new AbortController().signal),
  );
  const outputs = await Promise.all(calls);
  for (const [i, out] of outputs.entries())
    expect(out).toBe(`1 matches for "item":\n\n#${i} [user] item-${i}`);
});

it("rejects already cancelled requests", async () => {
  await expect(tool.run("#0", ["a"], AbortSignal.abort())).rejects.toMatchObject({
    name: "AbortError",
  });
});
it("disposes running and queued calls on reload", async () => {
  const results = Promise.allSettled([tool.run("#0"), tool.run("#0:text")]);
  await tool.shutdown();
  expect(await results).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
});
it("does not trust an unchanged modification time", async () => {
  utimesSync(file, 100, 100);
  await tool.run("#0");
  writeFileSync(file, row("a", "modified"));
  utimesSync(file, 100, 100);
  expect(await tool.run("#0")).toContain("modified");
});
it("does not assume a growing file was only appended to", async () => {
  await tool.run("#0");
  writeFileSync(file, row("a", "modified") + row("b", "additional"));
  expect(await tool.run("#0")).toContain("modified");
});
it("keeps independent lineage snapshots over an append", async () => {
  await tool.run("#0");
  appendFileSync(file, row("b", "additional"));
  const [a, b] = await Promise.all([tool.run("#1:text"), tool.run("#1:text", ["b"])]);
  expect(a).toContain("outside active lineage");
  expect(b).toContain("additional");
});

it("rechecks changed fork ancestry even when the child is unchanged", async () => {
  const parent = join(dir, "parent.jsonl");
  const header = (parentSession?: string) =>
    JSON.stringify({ type: "session", parentSession }) + "\n";
  writeFileSync(parent, header() + row("hidden", "unrelated") + row("a", "original"));
  writeFileSync(file, header(parent) + row("a", "original"));
  expect(await tool.run("#1:text")).toContain("original");
  rmSync(parent);
  expect(await tool.run("#1:text")).toContain("outside active lineage");
});

it("indexes the live branch only once during an observation burst", async () => {
  writeFileSync(file, header("one") + row("a", "original"));
  const id = vi.fn(() => "unused");
  const unrelated = {
    type: "message",
    get id() {
      return id();
    },
  };
  const source = { type: "message", id: "a", message: { role: "user", content: "evidence" } };
  const query = "abc123abc123";
  const leaf = {
    type: "custom",
    id: "ledger",
    customType: "om.observations.recorded",
    data: {
      coversUpToId: "a",
      observations: [
        {
          id: query,
          content: "observed",
          sourceEntryIds: ["a"],
          timestamp: "2000-01-01T00:00:00.000Z",
          relevance: "high",
          tokenCount: 4,
        },
      ],
    },
  };
  const sm = {
    ...manager("one"),
    getLeafEntry: () => leaf,
    getBranch: () => [unrelated, source, leaf],
  };
  const replies = await Promise.all(Array.from({ length: 16 }, () => tool.execute({ query }, sm)));
  expect(replies.every((r) => r.content[0].text.includes("evidence"))).toBe(true);
  // Only the lineage set and the source index need to visit this entry.
  expect(id.mock.calls.length).toBeLessThanOrEqual(4);
});

it("maps live observation sources to file indices without cloning branch payloads or revealing redacted thinking", async () => {
  const memory = "abc123abc123";
  const source = {
    type: "message",
    id: "a",
    details: { notCloneable: () => {} },
    message: {
      role: "assistant",
      content: [
        { type: "thinking", redacted: true, thinking: "sensitive" },
        { type: "text", text: "live answer" },
      ],
    },
  };
  const ledger = {
    type: "custom",
    id: "ledger",
    customType: "om.observations.recorded",
    data: {
      coversUpToId: "a",
      observations: [
        {
          id: memory,
          content: "observed",
          sourceEntryIds: ["a"],
          timestamp: "2000-01-01T00:00:00.000Z",
          relevance: "high",
          tokenCount: 4,
        },
      ],
    },
  };
  const result = await tool.run(memory, [], undefined, [source, ledger]);
  expect(result).toContain("(at index #0)");
  expect(result).toContain("live answer");
  expect(result).not.toContain("sensitive");
});

it("does not render a memory's remaining sources after its whole source block is over budget", async () => {
  const memory = "abc123abc123";
  const source = {
    type: "message",
    id: "a",
    message: { role: "user", content: "x".repeat(60_000) },
  };
  const read = vi.fn(() => ({ role: "user", content: "unnecessary" }));
  const second = {
    type: "message",
    id: "b",
    get message() {
      return read();
    },
  };
  const ledger = {
    type: "custom",
    id: "ledger",
    customType: "om.observations.recorded",
    data: {
      coversUpToId: "b",
      observations: [
        {
          id: memory,
          content: "observed",
          sourceEntryIds: ["a", "b"],
          timestamp: "2000-01-01T00:00:00.000Z",
          relevance: "high",
          tokenCount: 4,
        },
      ],
    },
  };
  const result = await tool.run(memory, [], undefined, [source, second, ledger]);
  expect(result).toContain("related content omitted");
  expect(read).not.toHaveBeenCalled();
});

it("doesn't poison the lane after a filesystem error", async () => {
  rmSync(file);
  const path = file;
  file = dir;
  await expect(tool.run("#0")).rejects.toThrow();
  file = path;
  writeFileSync(file, row("a", "recovered"));
  expect(await tool.run("#0")).toContain("recovered");
});

it("skips malformed message content without failing other valid results", async () => {
  appendFileSync(
    file,
    JSON.stringify({
      type: "message",
      id: "b",
      message: { role: "assistant", content: { not: "an array" } },
    }),
  );
  expect(await tool.run("original", ["a", "b"])).toContain("#0 [user] original");
});
