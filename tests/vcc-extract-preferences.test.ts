import { describe, it, expect } from "vitest";
import { extractPreferences, dedupPreferencesAgainstGoals } from "../src/extract/preferences.js";
import type { NormalizedBlock } from "../src/types.js";

describe("extractPreferences", () => {
  it("returns empty for no blocks", () => {
    expect(extractPreferences([])).toEqual([]);
  });

  it("captures preference patterns from user", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "I prefer TypeScript over JavaScript" },
    ];
    expect(extractPreferences(blocks).length).toBe(1);
  });

  it("ignores assistant blocks", () => {
    const blocks: NormalizedBlock[] = [{ kind: "assistant", text: "I always use best practices" }];
    expect(extractPreferences(blocks)).toEqual([]);
  });

  it("quotes a standing request with its source", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Always run checks.", sourceIndex: 0 },
    ];
    expect(extractPreferences(blocks)).toEqual(["Always run checks. (#0)"]);
  });
});

describe("extractPreferences — question gate precision", () => {
  it("captures a directive phrased as a question", () => {
    // "Can you …" is a request, not an information question.
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Can you always run tests before pushing?" },
    ];
    expect(extractPreferences(blocks).length).toBe(1);
  });

  it("still drops information questions", () => {
    for (const text of [
      "What should I use here?",
      "How do I enable debug logging?",
      "Which do you prefer?",
      "为什么这里是 any？",
    ]) {
      expect(extractPreferences([{ kind: "user", text }])).toEqual([]);
    }
  });

  it("drops CJK information questions that contain a standing-instruction marker", () => {
    // Matches 以后 but asks for information — must not become a preference.
    for (const text of ["为什么以后要用 pnpm？", "以后怎么提交代码？"]) {
      expect(extractPreferences([{ kind: "user", text }])).toEqual([]);
    }
  });

  it("drops rhetorical why-questions in English and CJK alike", () => {
    // "Why not use pnpm?" nudges toward pnpm, but it is phrased as a
    // question — distinguishing rhetorical nudges from information-seeking
    // needs semantic analysis, so both languages drop them, consistently
    // with the English opener gate (which drops "Why …?" unconditionally).
    for (const text of ["Why don't we use pnpm?", "为什么不用 pnpm？"]) {
      expect(extractPreferences([{ kind: "user", text }])).toEqual([]);
    }
  });

  it("drops questions wrapped in quotation marks", () => {
    // nonEmptyLines only trims whitespace — paired quotes survive and bypass
    // the terminal-punctuation check, so a quoted question that also contains
    // a marker (“以后怎么提交代码？”) was emitted as a preference.
    for (const text of ["“以后怎么提交代码？”", '"Why should we always use pnpm?"']) {
      expect(extractPreferences([{ kind: "user", text }])).toEqual([]);
    }
  });
});

describe("extractPreferences — distinguish recent requests from standing preferences", () => {
  it.each([
    "please use bun instead of node",
    "please revert that change",
    "stop using this for now",
    "that's wrong",
    "I prefer option B for this task",
    "Example: Always push changes.",
    "The docs prefer alphabetical order",
    "回退",
    "先不要管上面的了",
    "不用加注释了，代码自解释",
    "下次记得更新 changelog",
    "必须用 pnpm，不能用 npm",
    "不要用 any 类型，用具体类型",
    "Always run tests:\n- if requested",
    "Example:\nAlways sign changes.",
    "I prefer tea today.",
    "Never mind.",
    "Always a pleasure.",
    "I prefer option A for the survey.",
    "Always run checks for this ticket only.",
    "I prefer the first one.",
    "Thanks!\nExample:\nAlways sign changes.",
    "Thanks!\nAlways run tests:\n- if requested",
    "Thanks!\nAlways run tests.\nActually skip them.",
    "Thanks, always use the mock for this run.",
    "Always run checks in this repo for this ticket only.",
    "Please don't use that branch.",
    "Please don't use emojis in this reply.",
    "Please don't use those scripts.",
    "Please don't commit yet.",
    "Please don't use credentials for the demo.",
    "Don't ever.",
    "Always run tests.\n> Never push changes.",
  ])("does not promote ambiguous or temporary evidence: %s", (text) => {
    expect(extractPreferences([{ kind: "user", text }])).toEqual([]);
  });
  it("deduplicates across optional refs and whitespace", () => {
    expect(
      dedupPreferencesAgainstGoals(
        ["I prefer JS (#1)", "Use tabs", "Always run tests (#3)"],
        ["I  prefer js (#9)", "Use tabs (#4)"],
      ),
    ).toEqual(["Always run tests (#3)"]);
  });
  it.each([
    "Please always include tests.",
    "Going forward, report missing links.",
    "I prefer command-line tools for development.",
  ])("keeps explicit standing evidence: %s", (text) => {
    expect(extractPreferences([{ kind: "user", text }])).toEqual([text]);
  });
  it.each([
    "Always use pnpm for this project.",
    "Never commit in this repo without running tests.",
    "Always run checks on this repository.",
    "Thanks!\nAlways run tests before pushing.",
    "Thank you, please always include tests.",
    "OK.\n\nNever push secrets.\nAlways run tests.",
    "Please don't use emojis.",
    "Please don’t use abbreviations.",
    "Don't ever force-push.",
    "Please do not ever overwrite originals.",
  ])("retains the complete scoped or conversational directive: %s", (text) => {
    expect(extractPreferences([{ kind: "user", text, sourceIndex: 14 }])).toEqual([
      text.replace(/\s+/gu, " ") + " (#14)",
    ]);
  });
  it("keeps the most recent source of repeated advice", () => {
    expect(
      extractPreferences(
        [1, 2].map((sourceIndex) => ({ kind: "user", text: "Never push secrets.", sourceIndex })),
      ),
    ).toEqual(["Never push secrets. (#2)"]);
  });
});

describe("extractPreferences — CJK standing instructions", () => {
  it("captures 记住 directives", () => {
    expect(extractPreferences([{ kind: "user", text: "记住提交信息用中文" }]).length).toBe(1);
  });

  it("captures future-scoped instructions", () => {
    for (const text of ["以后提交前先跑一遍测试", "以后不要用 pnpm run dev，用 vitest。"]) {
      expect(extractPreferences([{ kind: "user", text }]).length).toBe(1);
    }
  });

  it("does not capture 记住 acknowledgements", () => {
    // 记住了/记住吧/记住哦 acknowledges a previous message — no directive.
    for (const text of ["记住了", "记住了，谢谢", "记住吧"]) {
      expect(extractPreferences([{ kind: "user", text }])).toEqual([]);
    }
  });

  it("does not capture chatter containing excluded broad negatives", () => {
    for (const text of ["别人都说这个方案好", "如果不行的话就告诉我", "这个不对吧，我再看看"]) {
      expect(extractPreferences([{ kind: "user", text }])).toEqual([]);
    }
  });
});
