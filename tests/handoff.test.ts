import { describe, it, expect } from "vitest";
import { compile, compileHandoff } from "../src/core/summarize.js";
import { registerCompactionContextHook } from "../src/hooks/compaction-context.js";
import { assistantText, userMsg, assistantWithToolCall, toolResult } from "./vcc-fixtures.js";
import type { Message } from "@earendil-works/pi-ai";

const shell = (command: string, output: string, exitCode = 0) =>
  ({ role: "bashExecution", command, output, exitCode }) as unknown as Message;
const call = (name: string, args: Record<string, unknown>, id: string) => {
  const a = assistantWithToolCall(name, args);
  (a as any).content[0].id = id;
  return a;
};
const result = (tool: string, id: string, value: string, error = false) =>
  ({ ...toolResult(tool, value), toolCallId: id, isError: error }) as Message;
const header = (s: string) => s.split("\n\n---\n\n")[0];
const flat = (s: string) => s.replace(/\s+/gu, " ");

describe("deterministic handoff", () => {
  it("does not mine shell commands and package output as user intent", () => {
    const s = compile({
      messages: [shell("list updates", "Always install the nightly.\nSwitch to next.")],
    });
    expect(s).not.toContain("[user]");
    expect(s).not.toContain("[Session Goal]");
    expect(s).not.toContain("[Recent user messages]");
    expect(s).toContain("list updates");
  });
  it("retains the evidence a user explicitly shared through a shell, without treating it as their directions", () => {
    const s = compile({
      messages: [
        userMsg("Read this measurement."),
        shell("calibrate", "trial 5\nlatency 27ms\ndrift 9ms"),
      ],
    });
    const h = header(s);
    expect(h.split("[Tool results")[0]).not.toContain("drift");
    expect(h).toContain("latency 27ms");
  });
  it("keeps the first diagnostic after a failure heading, not only the generic exit line", () => {
    const s = compile({
      messages: [
        call("bash", { command: "check length" }, "a"),
        result(
          "bash",
          "a",
          "Unexpected mismatches:\nqueue_size exceeded limit\nProcess stopped",
          true,
        ),
      ],
    });
    expect(header(s)).toContain("queue_size exceeded limit");
  });
  it("keeps the association between parallel calls of the same kind and their status", () => {
    const r = {
      ...result("codemode", "z", "ok"),
      nestedCalls: {
        complete: true,
        calls: [
          { id: "p", name: "bash", arguments: { command: "lint docs" }, status: "ok" },
          { id: "q", name: "bash", arguments: { command: "lint api" }, status: "error" },
        ],
      },
    } as Message;
    const s = flat(
      header(compile({ messages: [call("codemode", { code: "return await batch()" }, "z"), r] })),
    );
    expect(s).toMatch(/lint docs.{0,6}ok/);
    expect(s).toMatch(/lint api.{0,6}error/);
  });
  it("distinguishes partial success of custom tools without publishing their arguments", () => {
    const r = {
      ...result("codemode", "batch", "Ten checked in. Two refused: C and F."),
      nestedCalls: {
        complete: true,
        calls: [
          { id: "c", name: "reserve", arguments: { party: "privateAmber" }, status: "error" },
          { id: "d", name: "reserve", arguments: { party: "privateMint" }, status: "ok" },
        ],
      },
    } as Message;
    const s = header(
      compile({ messages: [call("codemode", { code: "return await reserveAll()" }, "batch"), r] }),
    );
    expect(s).toContain("Two refused: C and F.");
    expect(s).not.toContain("privateAmber");
  });
  it.each([false, true])(
    "does not republish read bodies from a partially failed batch (outer error %s)",
    (error) => {
      const r = {
        ...result("codemode", "batch", "Pending internal draft. Missing file.", error),
        nestedCalls: {
          complete: true,
          calls: [
            { id: "p", name: "read", status: "ok" },
            { id: "q", name: "read", status: "error" },
          ],
        },
      } as Message;
      const s = compile({
        messages: [call("codemode", { code: "return await load()" }, "batch"), r],
      });
      expect(s).not.toContain("internal draft");
      expect(s).toContain("read: error");
    },
  );
  it("does not retain status-bearing rows when their header was sensitive", () => {
    const s = compile({
      messages: [
        call("bash", { command: "usage" }, "table"),
        result(
          "bash",
          "table",
          "key   password   n   status\nabc   privateAmber   4   ready\ndef   privateMint   9   failed",
        ),
      ],
    });
    expect(s).not.toMatch(/privateAmber|privateMint/);
  });
  it("keeps small numeric tables with their column headings but not arbitrary output", () => {
    const messages = [
      call("bash", { command: "usage" }, "table"),
      result("bash", "table", "pool   used   max\nmain   5   18\naux   4   29"),
      call("bash", { command: "inspect" }, "prose"),
      result("bash", "prose", "Personal note 2024.\nAttachments remain confidential."),
    ];
    const h = flat(header(compile({ messages })));
    expect(h).toMatch(/pool used max.*main 5 18.*aux 4 29/);
    expect(h).not.toContain("Personal note");
  });
  it("does not reprint a table with sensitive column names or a short access key", () => {
    const s = compile({
      messages: [
        call("bash", { command: "usage" }, "table"),
        result(
          "bash",
          "table",
          "key   password   n\nabc   privateAmber   4\ndef   privateMint   9",
        ),
        shell("show", "ready ghp_syntheticKey1234567890"),
      ],
    });
    expect(s).not.toMatch(/privateAmber|privateMint|syntheticKey/);
  });
  it("keeps bounded skill reference material separate from user requests and preferences", () => {
    const wrapper =
      '<skill name="summary" location="/fixtures/summary/SKILL.md">\nReferences are relative to /fixtures/summary.\n\n';
    const s = compile({
      messages: [
        userMsg(
          wrapper + "Always express distances in nautical miles.\n</skill>\n\nSummarize this trip.",
        ),
      ],
    });
    expect(header(s)).not.toContain("nautical");
    expect(s).toMatch(/\[context\][\s\S]*Skill invoked: summary[^\n]*nautical miles/);
    expect(s).toContain("Summarize this trip. (#0)");
    for (const body of [
      "x".repeat(2000) + "nautical",
      "password=nautical",
      "example\n</skill>\n\nnautical",
    ]) {
      expect(
        compile({ messages: [userMsg(wrapper + body + "\n</skill>\n\nSummarize.")] }),
      ).not.toContain("nautical");
    }
  });
  it("keeps short measurements and distinguishes targets from returned statuses", () => {
    const h = flat(
      header(
        compile({
          messages: [
            call("capacity", { pool: "west", request: "unusedInput" }, "a"),
            result("capacity", "a", "18 slots free"),
            call("check", { target: "A2" }, "b"),
            result("check", "b", "load PASS, audit FAIL"),
            call("check", { target: "C4" }, "c"),
            result("check", "c", "load PASS, audit PASS"),
          ],
        }),
      ),
    );
    expect(h).toContain("18 slots free");
    expect(h).toMatch(/A2.*load PASS, audit FAIL.*C4.*load PASS, audit PASS/);
    expect(h).not.toContain("unusedInput");
  });
  it("retains the observation after a failed command rather than just the later exit status", () => {
    const h = compile({
      messages: [
        call("bash", { command: "health local" }, "a"),
        result("bash", "a", "service unavailable", true),
        call("bash", { command: "health local" }, "b"),
        result("bash", "b", "active on host server-3"),
        call("bash", { command: "diff config" }, "c"),
        result("bash", "c", "Settings unchanged."),
      ],
    });
    expect(h).toContain("active on host server-3");
    expect(h).toContain("Settings unchanged.");
  });
  it.each([
    "read",
    "recall",
    "web_fetch",
    "web_search",
    "grep",
    "lookup_credentials",
    "load_file",
    "auth_status",
    "memory_search",
  ])("does not republish successful %s payloads as measurements", (name) => {
    expect(
      compile({ messages: [call(name, {}, "m"), result(name, "m", "personal data, 32 passed")] }),
    ).not.toContain("personal data");
  });
  it.each([
    "ready token=privateAmber",
    "pending https://privateAmber.example",
    "privateAmber approved " + "z".repeat(220),
    '{"password":"privateAmber", "state":"ready"}',
    "privateAmber: 1234567890123456",
  ])("does not treat a long, structured or sensitive payload as a measurement: %s", (body) => {
    expect(
      compile({
        messages: [
          call("poll", { target: "not a symbolic key privateAmber" }, "m"),
          result("poll", "m", body),
        ],
      }),
    ).not.toContain("privateAmber");
  });
  it.each([
    ["get_otp", "Your verification code is 123456"],
    ["get_note", "Meet Alice at 5 near reception."],
    ["custom", "Meet Alice at 5 near reception."],
    ["value", "temporary PIN: 4587"],
    ["check", "OTP pending: 123456"],
  ])("avoids private numeric prose from %s", (name, body) => {
    const s = compile({ messages: [call(name, {}, "m"), result(name, "m", body)] });
    expect(s).not.toContain(body);
  });
  it.each([
    ["task_status", "task failed"],
    ["probe", "latency 27ms"],
    ["probe", "latency 27 ms"],
    ["profile_check", "validation passed"],
  ])("reports %s status and quantities: %s", (name, body) => {
    const s = compile({ messages: [call(name, {}, "m"), result(name, "m", body)] });
    expect(header(s)).toContain(body);
  });
  it("distinguishes identical errors on separate symbolic targets", () => {
    const s = flat(
      header(
        compile({
          messages: [
            call("check", { target: "A2" }, "first"),
            call("check", { target: "B4" }, "second"),
            result("check", "first", "rate limit", true),
            result("check", "second", "rate limit", true),
          ],
        }),
      ),
    );
    expect(s).toMatch(/A2.*rate limit.*B4.*rate limit/);
  });
  it("keeps task corrections even if an earlier message quotes a noise phrase", () => {
    const s = compile({
      messages: [userMsg("The UI says “No response requested.” Do not restart.")],
    });
    expect(header(s)).toContain("Do not restart. (#0)");
  });
  it("does not make a status claim based on the word fail", () => {
    const s = compile({
      messages: [assistantText("There are no missing records and no failed imports.")],
    });
    expect(s).not.toContain("[Outstanding Context]");
    expect(s).not.toContain("[Earlier reports");
  });
  it("shows ordered results with their own commands for concurrent invocations", () => {
    const s = flat(
      header(
        compile({
          messages: [
            call("bash", { command: "check north" }, "n"),
            call("bash", { command: "check south" }, "s"),
            result("bash", "s", "region offline", true),
            result("bash", "n", "12 tests passed"),
          ],
        }),
      ),
    );
    expect(s).toMatch(/check south.*region offline.*\(#2\).*check north.*12 tests passed.*\(#3\)/);
  });
  it("preserves a later verification even with a different command", () => {
    const s = flat(
      header(
        compile({
          messages: [
            call("bash", { command: "make verify" }, "one"),
            result("bash", "one", "FAILED metrics", true),
            call("bash", { command: "make verify --retry" }, "two"),
            result("bash", "two", "metrics PASS"),
          ],
        }),
      ),
    );
    expect(s).toMatch(/FAILED metrics.*metrics PASS/);
    expect(s).not.toContain("[Outstanding Context]");
  });
  it("carries real checks across a window of routine commands", () => {
    const first = compileHandoff({
      messages: [
        call("bash", { command: "check queue" }, "a"),
        result("bash", "a", "update queue FAIL", true),
        call("bash", { command: "inspect retry" }, "b"),
        result("bash", "b", "update queue PASS"),
      ],
    });
    const messages = Array.from({ length: 10 }, (_, i) => [
      call("bash", { command: "ls dir" + i }, String(i)),
      result("bash", String(i), "tmp"),
    ]).flat();
    const next = compileHandoff({
      previousSummary: first.summary,
      previousState: first.state,
      messages,
    });
    expect(header(next.summary)).toContain("update queue PASS");
  });
  it("carries quiet retries across a compaction before pruning command traffic", () => {
    const a = compileHandoff({
      messages: [
        call("bash", { command: "sandbox-check" }, "a"),
        result("bash", "a", "FAIL", true),
      ],
    });
    const msgs = [
      call("bash", { command: "sandbox-check" }, "b"),
      result("bash", "b", ""),
      ...Array.from({ length: 10 }, (_, i) => [
        call("bash", { command: "ls dir" + i }, String(i)),
        result("bash", String(i), "tmp"),
      ]).flat(),
    ];
    const replay = compileHandoff(
      { previousSummary: a.summary, previousState: a.state, messages: msgs },
      true,
    );
    expect(flat(header(replay.summary))).toContain('"sandbox-check" · ok');
    expect(flat(header(replay.segment))).toContain('"sandbox-check" · ok');
    expect(replay.segment).not.toContain("FAIL");
  });
  it("demotes earlier commit claims without a legacy goal header", () => {
    const s = compile({
      messages: [userMsg("continue")],
      previousSummary: "[Files And Changes]\n- Read: a\n\n[Commits]\n- 789012345: run id",
    });
    expect(header(s)).toContain("Commit claim: 789012345");
    expect(header(s)).not.toContain("[Commits]");
  });
  it("gives a later quiet retry the same priority as the earlier error", () => {
    const messages = [
      call("bash", { command: "make test" }, "a"),
      result("bash", "a", "FAIL", true),
      ...Array.from({ length: 7 }, (_, i) => [
        call("bash", { command: "check " + i }, String(i)),
        result("bash", String(i), "FAIL", true),
      ]).flat(),
      call("bash", { command: "make test" }, "b"),
      result("bash", "b", ""),
    ];
    expect(flat(header(compile({ messages })))).toContain('"make test" · ok');
  });
  it("omits sensitive structured output, commands and error lines", () => {
    const messages = [
      call("bash", { command: "test" }, "x"),
      result("bash", "x", '{"status":"ready","token":"privateAmber"}'),
      call("bash", { command: "TOKEN=privateAmber run" }, "y"),
      result("bash", "y", "failure: password=privateAmber", true),
    ];
    expect(compile({ messages })).not.toContain("privateAmber");
  });
  it("retains the visible part of a long native summary when its tail is followed by a short request", () => {
    const native = "Finished migrations.\n".repeat(650) + "Archive revision R7.";
    expect(compile({ previousSummary: native, messages: [userMsg("What remains?")] })).toContain(
      "Archive revision R7.",
    );
  });
  it("keeps reminder text quoted in the user turn independent from the actual footer", () => {
    const quote = "The conversation before this point has been compacted";
    const r = compileHandoff({ messages: [userMsg("Explain this text: " + quote)] });
    expect(r.body).toContain(quote);
    expect(r.footer).toContain("Use \x60recall\x60");
  });
  it("keeps verification outcomes over later routine command traffic", () => {
    const messages = [
      call("bash", { command: "check queue" }, "a"),
      result("bash", "a", "update queue FAIL", true),
      call("bash", { command: "inspect retry" }, "b"),
      result("bash", "b", "update queue PASS"),
    ];
    for (let i = 0; i < 25; i++)
      messages.push(
        call("bash", { command: `ls temp-${i}` }, `x${i}`),
        result("bash", `x${i}`, "document.txt"),
      );
    expect(header(compile({ messages }))).toContain("update queue PASS");
  });
  it("does not silently promote a pasted Ran transcript into a commit", () => {
    const s = compile({
      messages: [userMsg("Ran `git commit`\n```\n[main 8e731a9] A quoted example\n```")],
    });
    expect(s).not.toContain("[Commits]");
  });
  it("preserves a cited standing instruction when it leaves the rolling quote window", () => {
    const a = compileHandoff({
      messages: [userMsg("Fix packaging."), userMsg("Always run checks in this repository.")],
      sourceIndices: [10, 13],
    });
    const b = compileHandoff({
      previousSummary: a.summary,
      previousState: a.state,
      messages: Array.from({ length: 16 }, (_, i) => userMsg(`Report on case ${i}.`)),
      sourceIndices: Array.from({ length: 16 }, (_, i) => i + 20),
    });
    expect(header(b.summary)).toContain(
      "[Earlier preference quotes]\n- Always run checks in this repository. (#13)",
    );
  });
  it("does not treat successful reads as permission to include their contents", () => {
    const s = compile({
      messages: [
        call("read", { path: "manifest" }, "one"),
        result("read", "one", "internal draft. All tests passed."),
      ],
    });
    expect(s).not.toContain("internal draft");
  });
  it("does not expose arbitrary successful bash output or credential values", () => {
    const s = compile({
      messages: [
        call("bash", { command: "inspect" }, "b"),
        result(
          "bash",
          "b",
          "password=amberpine\nInternal memo about the next launch\n4 tests passed",
        ),
      ],
    });
    expect(s).not.toContain("amberpine");
    expect(s).not.toContain("Internal memo");
    expect(s).toContain("4 tests passed");
  });
  it("keeps nested operation results distinct from an outer success", () => {
    const r = {
      ...result("codemode", "z", "ok"),
      nestedCalls: {
        complete: true,
        calls: [
          { id: "p", name: "inspect", status: "ok" },
          { id: "q", name: "probe", status: "error" },
        ],
      },
    } as Message;
    const s = compile({ messages: [call("codemode", { code: "return await check()" }, "z"), r] });
    expect(s).toMatch(/inspect[: ]+ok/);
    expect(s).toMatch(/probe[: ]+error/);
  });
  it("carries structured source records without reparsing prior quotes or dropping corrections", () => {
    const a = compileHandoff({
      messages: [
        userMsg("Inspect only; do not modify."),
        userMsg("Always use the company handbook."),
        userMsg("Keep literal [Commits] strings."),
      ],
      sourceIndices: [11, 20, 33],
    });
    const b = compileHandoff({
      previousSummary: a.summary,
      previousState: JSON.parse(JSON.stringify(a.state)),
      messages: [userMsg("Actually, include the appendix.")],
      sourceIndices: [57],
    });
    expect(header(b.summary)).toContain("Inspect only; do not modify. (#11)");
    expect(header(b.summary)).toContain("Actually, include the appendix. (#57)");
    expect(header(b.summary).match(/Always use the company handbook/g)).toHaveLength(1);
  });
  it("does not repeatedly grow a rolling handoff or drop its first worker assignment", () => {
    let x = compileHandoff({
      messages: [userMsg("Check sector 24. Report only.")],
      sourceIndices: [1],
    });
    for (let i = 2; i < 34; i++)
      x = compileHandoff({
        previousState: x.state,
        previousSummary: x.summary,
        messages: [
          userMsg("Continue " + i + " " + "context ".repeat(225) + "Keep the green copy."),
        ],
        sourceIndices: [i],
      });
    expect(header(x.summary)).toContain("Check sector 24. Report only. (#1)");
    expect(header(x.summary)).toContain("Keep the green copy. (#33)");
    expect(x.summary.length).toBeLessThan(16000);
  });
  it("falls back to the visible summary for malformed structured history", () => {
    const x = compileHandoff({
      previousSummary: "Earlier analysis from a different summarizer.",
      previousState: { version: 1, sessionGoal: ["bogus"] },
      messages: [userMsg("Continue")],
    });
    expect(x.summary).toContain("Earlier analysis");
    expect(x.summary).not.toContain("bogus");
  });
});

describe("first request after compaction", () => {
  function project(entries: unknown[], summary = "summary") {
    let handler: any;
    registerCompactionContextHook(
      {
        on: (e: string, h: any) => {
          if (e === "context") handler = h;
        },
      } as any,
      { config: {}, ensureConfig: () => {} } as any,
    );
    const messages = [
      { role: "compactionSummary", summary, timestamp: 1 },
      { role: "user", content: "Newer request" },
    ];
    const r = handler({ messages }, { sessionManager: { getBranch: () => entries } });
    return r?.messages ?? messages;
  }
  const compact = {
    type: "compaction",
    id: "cut",
    summary: "summary",
    details: { compactor: "blackhole", version: 1 },
  };
  const assistant = { type: "message", id: "reply", message: assistantText("I will continue.") };
  it("announces the boundary on the first request including after resume or a retry", () => {
    const a = project([assistant, compact, { type: "message", message: userMsg("next") }]);
    expect(a.at(-1)?.content).toContain("just compacted");
    expect(a[0].summary).toBe("summary");
    expect(
      project([
        compact,
        { type: "message", message: { ...assistant.message, stopReason: "error" } },
      ]).at(-1)?.content,
    ).toContain("just compacted");
  });
  it("only adds a suffix and preserves mid-history prompt patches on current Pi", () => {
    const hooks = new Map();
    registerCompactionContextHook(
      { on: (e: string, h: any) => hooks.set(e, h) } as any,
      { config: {}, ensureConfig: () => {} } as any,
    );
    const messages = [
      { role: "system", content: "prefix" },
      { role: "compactionSummary", summary: "summary" },
      { role: "system", content: "patch" },
      userMsg("next"),
    ];
    const ctx = {
      sessionManager: { getBranch: () => [compact], buildSessionProjection: () => {} },
    };
    expect(hooks.get("context")({ type: "context", messages }, ctx)).toBeUndefined();
    const projected = hooks.get("context_with_system")(
      { type: "context_with_system", messages },
      ctx,
    ).messages;
    expect(projected.slice(0, -1)).toEqual(messages);
    expect(projected.at(-1).content).toContain("just compacted");
  });
  it("does not announce an old, missing or foreign compaction", () => {
    for (const a of [
      project([compact, assistant]),
      project([compact], "different"),
      project([{ ...compact, details: {} }]),
    ])
      expect(a).toHaveLength(2);
  });
});
