import { describe, it, expect } from "vitest";
import { normalize } from "../src/core/normalize.js";
import { pairToolCalls } from "../src/extract/tool-evidence.js";
import type { NormalizedBlock } from "../src/types.js";

const call = (toolCallId?: string) => ({
  kind: "tool_call" as const,
  name: "bash",
  args: {},
  toolCallId,
});
const result = (toolCallId?: string, name = "bash") => ({
  kind: "tool_result" as const,
  name,
  text: "",
  isError: false,
  toolCallId,
});

describe("tool evidence", () => {
  it("keeps partial Pi nested call records on the outer result", () => {
    const nestedCalls = {
      complete: false,
      calls: [
        { id: "outer/0", name: "read", arguments: { path: "test" }, status: "ok" as const },
        {
          id: "outer/1",
          name: "bash",
          argumentsBytes: 12000,
          status: "error" as const,
          error: "exit 2",
        },
        { id: "outer/2", name: "write", status: "unfinished" as const },
      ],
    };
    const msg = {
      role: "toolResult" as const,
      toolName: "codemode",
      toolCallId: "outer",
      timestamp: 0,
      content: [],
      isError: false,
      nestedCalls,
    };
    expect(normalize([msg])).toMatchObject([{ toolCallId: "outer", nestedCalls }]);
  });
  it("does not trust malformed imported nested metadata", () => {
    const msg = {
      role: "toolResult" as const,
      toolName: "codemode",
      toolCallId: "batch",
      timestamp: 1,
      content: [],
      isError: false,
      nestedCalls: {
        complete: true,
        calls: [null, { name: "read", id: "batch/0", status: "ok", arguments: 42 }],
      },
    };
    expect(normalize([msg])).toMatchObject([{ nestedCalls: { calls: [], complete: false } }]);
  });
  it("honors a result's specific tool ID rather than an enclosing message ID", () => {
    const msg = {
      role: "toolResult" as const,
      toolName: "read",
      id: "message-id",
      toolCallId: "tool-id",
      timestamp: 1,
      content: [],
      isError: false,
    };
    expect(normalize([msg])).toMatchObject([{ toolCallId: "tool-id" }]);
  });
  it("respects a legacy imported result ID instead of treating it as ID-less", () => {
    const msg = {
      role: "toolResult" as const,
      toolName: "read",
      tool_call_id: "legacy",
      toolCallId: "",
      timestamp: 1,
      content: [],
      isError: false,
    };
    expect(normalize([msg])).toMatchObject([{ toolCallId: "legacy" }]);
  });
  it("indexes parallel same-tool calls in both directions", () => {
    const a = call("a"),
      b = call("b"),
      r = result("a"),
      s = result("b");
    const { byCall, byResult } = pairToolCalls([a, b, s, { kind: "context", text: "notice" }, r]);
    expect([byCall.get(a), byResult.get(s)]).toEqual([r, b]);
  });
  it.each<[string, NormalizedBlock[]]>([
    ["reversed", [result("a"), call("a")]],
    ["different IDs", [call("a"), result("b")]],
    ["different tools", [call("a"), result("a", "read")]],
    ["missing result ID", [call("a"), result()]],
    ["missing call ID", [call(), result("b")]],
    ["conflicting duplicate result", [call("a"), result("a"), { ...result("a"), isError: true }]],
    ["missing sibling ID", [call("a"), call(), result()]],
    ["missing sibling result ID", [call(), result("a"), result()]],
    ["duplicate pending ID", [call("a"), call("a"), result("a")]],
    ["ambiguous calls", [call(), call(), result()]],
    ["ambiguous results", [call(), result(), result()]],
    ["cross-turn legacy", [call(), { kind: "user", text: "next" }, result()]],
  ])("rejects %s", (_, blocks) => expect(pairToolCalls(blocks).byCall.size).toBe(0));
  it("allows a fresh pair after the previous invocation is complete", () => {
    expect(pairToolCalls([call("a"), result("a"), call("a"), result("a")]).byCall.size).toBe(2);
  });
  it("supports unambiguous parallel legacy calls of different names", () => {
    expect(
      pairToolCalls([call(), { ...call(), name: "read" }, result(undefined, "read"), result()])
        .byCall.size,
    ).toBe(2);
  });
});
