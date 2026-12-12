import { describe, it, expect } from "vitest";
import { extractGoals, MAX_GOALS } from "../src/extract/goals.js";
import type { NormalizedBlock } from "../src/types.js";

const user = (text: string, sourceIndex?: number): NormalizedBlock => ({
  kind: "user",
  text,
  sourceIndex,
});

describe("extractGoals: attributed user turns", () => {
  it("returns empty for no blocks", () => expect(extractGoals([])).toEqual([]));
  it("ignores non-user sources", () =>
    expect(
      extractGoals([
        { kind: "assistant", text: "hello" },
        { kind: "context", text: "cancel" },
      ]),
    ).toEqual([]));
  it("keeps a multiline request together with one source citation", () => {
    expect(
      extractGoals([user("Fix login bug\nCheck auth flow\nDo NOT implement a bypass", 0)]),
    ).toEqual(["Fix login bug Check auth flow Do NOT implement a bypass (#0)"]);
  });
  it("does not classify a discussion of alternatives as a scope change", () => {
    expect(
      extractGoals([user("Fix login", 3), user("What if we used tokens instead?", 9)]),
    ).toEqual(["Fix login (#3)", "What if we used tokens instead? (#9)"]);
  });
  it("does not invent refs when global lookup failed", () =>
    expect(extractGoals([user("stop")])).toEqual(["stop"]));
  it("preserves corrections, confirmations and short referents in order", () => {
    expect(extractGoals([user("¿Cuál?", 1), user("B", 5), user("回退", 7), user("ok", 9)])).toEqual(
      ["¿Cuál? (#1)", "B (#5)", "回退 (#7)", "ok (#9)"],
    );
  });
  it("keeps a long follow-up despite heavy tool traffic", () => {
    const tool: NormalizedBlock = { kind: "tool_call", name: "read", args: {} };
    const task = "Evaluate the plan. ".repeat(22) + "Only send a draft.";
    expect(
      extractGoals([
        user("Initial task"),
        user(task, 42),
        ...Array.from({ length: 2000 }, () => tool),
      ]),
    ).toEqual(["Initial task", task + " (#42)"]);
  });
  const turns = Array.from({ length: 20 }, (_, i) =>
    user("Start " + i + " 世界".repeat(2000) + " Do not publish.", i),
  );
  it("retains the assignment and newest corrections when full", () => {
    expect(extractGoals(turns).map((x) => x.match(/#(\d+)\)$/)?.[1])).toEqual([
      "0",
      "11",
      "12",
      "13",
      "14",
      "15",
      "16",
      "17",
      "18",
      "19",
    ]);
  });
  it("bounds total characters including references", () =>
    expect(extractGoals(turns).join("").length).toBeLessThanOrEqual(2000));
  it("keeps both ends and marks omissions", () =>
    expect(extractGoals(turns)).toEqual(
      Array.from({ length: MAX_GOALS }, () =>
        expect.stringMatching(/^Start .*….*Do not publish\. \(#\d+\)$/),
      ),
    ));
  it("returns unused shares to a longer assignment", () => {
    const task = "Deliver a plan. ".repeat(75).trim();
    expect(extractGoals([user(task), ...Array.from({ length: 9 }, () => user("next"))])[0]).toBe(
      task,
    );
  });
  it("does not drop a complete word at the start of the suffix", () => {
    // 2,000 - 5 for the gap - 997 for the prefix leaves a 998-character suffix.
    const tail = "Never release " + "x".repeat(984);
    expect(extractGoals([user("x".repeat(1100) + " " + tail)])[0]).toContain(" […] Never release ");
  });
  it("does not split supplementary characters", () =>
    expect(extractGoals([user("𠮷".repeat(2001), 4)]).join("")).not.toMatch(/[\uD800-\uDFFF]/u));
});
