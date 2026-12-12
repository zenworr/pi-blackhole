import { expect, test } from "vitest";
import { buildOwnCut } from "../src/hooks/before-compact.js";
import {
  branchSummary,
  compactionEntry,
  customMessage,
  rawMessage,
  observation,
  observationsRecordedEntry,
} from "./fixtures/session.js";

const edit = (id: string, targetId: string, content: string | null) => ({
  id,
  type: "context_edit",
  targetId,
  replacement: content === null ? null : { content },
});
const assistant = (id: string) =>
  rawMessage(id, "", { message: { role: "assistant", content: [{ type: "text", text: "old" }] } });
const prior = () => [
  rawMessage("retired", "RETIRED"),
  rawMessage("u", "old"),
  assistant("bad"),
  assistant("a"),
  compactionEntry("c", { firstKeptEntryId: "u" }),
  edit("del", "bad", null),
  edit("rep", "u", "new"),
  edit("rep2", "a", "ok"),
];

test.each(["minimal", "pi-default", "unobserved"] as const)(
  "effective %s cut preserves ids, applies edits once, and excludes earlier summaries",
  (mode) => {
    const marker = observationsRecordedEntry("coverage", {
      coversUpToId: "a",
      observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["retired", "a"] })],
    });
    const branch = [...prior(), marker, rawMessage("tail", "next")];
    expect(buildOwnCut(branch, "tail", mode)).toMatchObject({
      ok: true,
      firstKeptEntryId: "tail",
      selectedIds: ["u", "a"],
      messages: [
        { role: "user", content: "new" },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
      ],
    });
  },
);

test.each([customMessage("keep", "NOTICE"), branchSummary("keep", "BRANCH")])(
  "effective pi-default respects $type at the cut",
  (anchor) => {
    expect(
      buildOwnCut([...prior(), anchor, assistant("later")], "keep", "pi-default"),
    ).toMatchObject({ ok: true, firstKeptEntryId: "keep" });
  },
);

test("effective projection preserves omitted prior anchor position, latest edit and metadata distinction", () => {
  const branch = [
    ...prior(),
    edit("omit", "u", null),
    customMessage("k", "old"),
    edit("one", "k", null),
    edit("two", "k", "notice"),
    { type: "custom", id: "meta" },
    branchSummary("b", "branch"),
    assistant("next"),
  ];
  expect(buildOwnCut(branch, "meta", "pi-default")).toMatchObject({
    ok: true,
    firstKeptEntryId: "b",
    selectedIds: ["a", "k"],
    messages: [{ role: "assistant" }, { role: "custom", content: "notice" }],
  });
});

test("effective projection preserves Pi recovery's omitted suffix boundary", () => {
  expect(
    buildOwnCut(
      [rawMessage("start", "request"), assistant("bad"), edit("del", "bad", null)],
      "bad",
      "pi-default",
    ),
  ).toMatchObject({ ok: true, firstKeptEntryId: "bad", selectedIds: ["start"] });
});

test("effective projection never mutates raw entries", () => {
  const branch = prior();
  const raw = structuredClone(branch);
  buildOwnCut(branch, "a", "pi-default");
  expect(branch).toEqual(raw);
});
