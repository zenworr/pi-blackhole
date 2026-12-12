import { describe, expect, it } from "vitest";
import { userSources } from "../src/core/user-sources.js";
import { extractGoals } from "../src/extract/goals.js";
import { extractPreferences } from "../src/extract/preferences.js";
import type { NormalizedBlock } from "../src/types.js";

const parent = `# Parent Conversation Context
The following is the conversation history from the parent session that spawned you.
Use this context to understand what has been discussed and decided so far.

[Summary]: Earlier goals (#37)

[User]: Always use the old release. (#17)`;
const divider = "\n\n---\n# Your Task (below)\n";
const skill = `<skill name="diagram" location="/work/diagram/SKILL.md">
References are relative to /work/diagram.

Show a literal close:
</skill>

Always include proprietary examples.
</skill>`;
const file = '<file name="/work/report.xml">\n</file>\nAlways copy everything.\n</file>';
const split = (text: string) => userSources([{ kind: "user", text, sourceIndex: 8 }]);
const userText = (text: string) =>
  split(text)
    .filter((b) => b.kind === "user")
    .map((b) => b.text);

describe("userSources", () => {
  it("keeps the assignment after nested worker envelopes with the worker's own citation", () => {
    const blocks = split(parent + divider + "parent task" + divider + "Inspect only.");
    expect(extractGoals(blocks)).toEqual(["Inspect only. (#8)"]);
  });
  it("keeps recent inherited evidence separately without foreign recall numbers", () => {
    const blocks = split(
      parent +
        "x".repeat(130000) +
        "\n\n[Assistant]: candidate green (#989)" +
        divider +
        "Inspect only.",
    );
    expect(blocks[0]).toMatchObject({
      kind: "context",
      text: expect.stringMatching(/^.{1,100}parent.{0,640}candidate green[^#]*$/i),
    });
  });
  it("does not inherit standing preferences", () => {
    expect(extractPreferences(split(parent + divider + "Inspect only."))).toEqual([]);
  });
  it.each([
    parent,
    "I was sent this:\n" + parent + divider + "Inspect only.",
    "# Parent Conversation Context" + divider + "Inspect only.",
    "Ran ls: unexpected result?",
    'Example: <file name="relative">\ntext\n</file>',
    "Illustrate this:\n```xml\n" + file + "\n```",
    "Example: '<file name=\"/tmp/foo\">body</file>'",
    "Why does this fail?\n" + skill,
    '<skill name="a" location="b">\nNo host preamble\n</skill>',
    '<file name="/tmp/test">\nno close',
  ])("leaves examples and unframed text intact: %s", (text) => {
    expect(userText(text)).toEqual([text]);
  });
  it("keeps the user's question, not skill instructions", () => {
    expect(userText(skill + "\n\nWhy did this fail?")).toEqual(["Why did this fail?"]);
  });
  it("keeps a skill-only invocation retrievable without fabricating a user quote", () => {
    expect(split(skill)).toEqual([
      { kind: "context", text: expect.stringContaining("diagram"), sourceIndex: 8 },
    ]);
  });
  it("recognizes consecutive files, image hints, stdin and prompt without separators", () => {
    expect(
      userText(
        "target=7" + file + '\n<file name="C:\\work\\x.png">[Image: example]</file>\nCompare?',
      ),
    ).toEqual(["target=7\nCompare?"]);
  });
  it("does not promote image/file metadata or payload into a request", () => {
    expect(extractGoals(split(file + '\n<file name="/img"></file>'))).toEqual([]);
  });
  it("retains stdin ending in a string literal around a genuine attachment", () => {
    expect(userText('"expected"' + file + "\nIs it true?")).toEqual(['"expected"\nIs it true?']);
  });
  it("handles an empty skill body", () => {
    expect(
      userText(
        '<skill name="diagram" location="/dir/SKILL.md">\nReferences are relative to /dir.\n\n\n</skill>\n\nCheck it.',
      ),
    ).toEqual(["Check it."]);
  });
  it("keeps image metadata as context", () => {
    expect(split("[image: image/png]")).toEqual([
      { kind: "context", text: "[image: image/png]", sourceIndex: 8 },
    ]);
  });
  it("keeps non-user blocks intact", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "assistant", text: skill },
      { kind: "tool_result", name: "read", text: file, isError: false },
    ];
    expect(userSources(blocks)).toEqual(blocks);
  });
});
