// Offline: exercise the shipped extension's real compaction + context hooks, not a second summarizer.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
let seq = 0,
  clock = 0;
const time = () => 1700000000000 + ++clock;
const nextId = () => `run-${++seq}`;

const [file, bundle, output] = process.argv.slice(2).map((p) => resolve(p));
const cases = JSON.parse(readFileSync(file, "utf8"));
const cwd = mkdtempSync(join(tmpdir(), "blackhole-eval-"));
const agentDir = join(cwd, "agent");
process.env.HOME = cwd;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.chdir(cwd);
mkdirSync(join(agentDir, "pi-blackhole"), { recursive: true });
writeFileSync(
  join(agentDir, "pi-blackhole", "pi-blackhole-config.json"),
  JSON.stringify({
    memory: false,
    compaction: "auto",
    compactionEngine: "blackhole",
    tailBehavior: "pi-default",
    statusBar: false,
  }),
);
globalThis.fetch = async () => {
  throw Error("Network disabled for rendering");
};
const {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  DefaultResourceLoader,
  SettingsManager,
  convertToLlm,
} = await import(process.env.PI_SDK || "@earendil-works/pi-coding-agent");
const modelRuntime = await ModelRuntime.create();
const model = modelRuntime.getModel("openai", "gpt-4o");
assert(model);
const text = (value) => [{ type: "text", text: value }];
const assistant = (value) => ({
  role: "assistant",
  content: text(value),
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 80,
    output: 12,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 92,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: time(),
});
function append(sm, t, ops) {
  if (t.filler) {
    for (let i = 0; i < t.filler; i++) {
      append(sm, { tool: "read", args: { path: `docs/guide-${i}.md` }, out: `Example ${i}` }, ops);
      append(
        sm,
        {
          assistant: `I checked the formatting of example ${i} and will move to the next section of the reference.`,
        },
        ops,
      );
      if (i % 4 === 0)
        append(
          sm,
          {
            tool: "read",
            args: { path: `docs/appendix-${i}.md` },
            out: "Missing file",
            error: true,
          },
          ops,
        );
    }
    return;
  }
  if (t.notice) {
    const id = nextId();
    sm.appendCustomMessageEntry(
      "subagent-notification",
      `<task-notification> <task-id>${id}</task-id> <tool-use-id>call_${id}</tool-use-id> <output-file>/tmp/tasks/${id}.output</output-file> <status>Done</status> <summary>Review completed</summary> <result>${t.notice}</result> <usage><tool_uses>3</tool_uses></usage> </task-notification>`,
      true,
    );
    return;
  }
  if (t.shell) {
    sm.appendMessage({
      role: "bashExecution",
      command: t.shell,
      output: t.out,
      exitCode: t.exit ?? 0,
      cancelled: false,
      truncated: false,
      timestamp: time(),
    });
    return;
  }
  if (t.assistant) {
    sm.appendMessage(assistant(t.assistant));
    return;
  }
  if (t.tool) {
    const id = nextId();
    const op = ({ name, arguments: args }) => {
      if (["edit", "write", "read"].includes(name) && args?.path)
        ops[{ edit: "edited", write: "written", read: "read" }[name]].add(args.path);
    };
    const call = { type: "toolCall", id, name: t.tool, arguments: t.args };
    op(call);
    sm.appendMessage({ ...assistant(""), content: [call], stopReason: "toolUse" });
    const result = {
      role: "toolResult",
      toolName: t.tool,
      toolCallId: id,
      isError: !!t.error,
      content: text(t.out),
      timestamp: time(),
    };
    if (t.nested) {
      assert(
        t.nested.every(
          (op) => ["ok", "error", "unfinished"].includes(op.status) && op.name && op.arguments,
        ),
        "Use Pi nested-call metadata",
      );
      result.nestedCalls = { complete: true, calls: t.nested.map((x) => ({ id: nextId(), ...x })) };
      t.nested.forEach(op);
    }
    sm.appendMessage(result);
    return;
  }
  if (t.parent)
    assert(/^\[(User|Assistant|Summary)\]: /.test(t.parent), "Use a Pi parent transcript");
  const value = t.parent
    ? `# Parent Conversation Context\nThe following is the conversation history from the parent session that spawned you.\nUse this context to understand what has been discussed and decided so far.\n\n${t.parent}\n\n---\n# Your Task (below)\n${t.task}`
    : t.skill
      ? `<skill name="sample" location="/fixtures/sample/SKILL.md">\nReferences are relative to /fixtures/sample.\n\n${t.skill}\n</skill>\n\n${t.request}`
      : t.user;
  assert.equal(typeof value, "string");
  sm.appendMessage({ role: "user", content: text(value), timestamp: time() });
}
async function render(c) {
  seq = 0;
  clock = 0;
  const sm = SessionManager.inMemory(cwd),
    settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noExtensions: true,
    additionalExtensionPaths: [bundle],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    model,
    modelRuntime,
    cwd,
    agentDir,
    resourceLoader,
    sessionManager: sm,
    settingsManager,
    noTools: true,
  });
  try {
    const errors = [];
    await session.bindExtensions({ mode: "rpc", onError: (e) => errors.push(String(e.error)) });
    let previousSummary;
    const runner = session.extensionRunner;
    for (const window of c.turns) {
      const fileOps = { read: new Set(), written: new Set(), edited: new Set() };
      for (const t of Array.isArray(window) ? window : [window]) append(sm, t, fileOps);
      const prepared = sm
        .buildSessionContext()
        .messages.filter((m) => m.role !== "compactionSummary" && m.role !== "system");
      const keep = sm.appendMessage(assistant("I am ready for the next step."));
      const result = await runner.emit({
        type: "session_before_compact",
        reason: "threshold",
        willRetry: false,
        branchEntries: sm.getBranch(),
        preparation: {
          firstKeptEntryId: keep,
          previousSummary,
          fileOps,
          messagesToSummarize: prepared,
          turnPrefixMessages: [],
          tokensBefore: 30000,
          settings: { reserveTokens: 16384, keepRecentTokens: 20000 },
        },
        signal: new AbortController().signal,
      });
      assert.deepEqual(errors, []);
      const cut = result?.compaction;
      assert.equal(cut?.details?.compactor, "blackhole");
      assert.equal(cut.firstKeptEntryId, keep);
      sm.appendCompaction(cut.summary, keep, cut.tokensBefore, cut.details, true);
      previousSummary = cut.summary;
      await runner.emit({
        type: "session_compact",
        compactionEntry: sm.getLeafEntry(),
        reason: "threshold",
        willRetry: false,
        fromExtension: true,
      });
    }
    for (const t of c.tail ?? [])
      append(sm, t, { read: new Set(), written: new Set(), edited: new Set() });
    sm.appendMessage({ role: "user", content: text(c.question), timestamp: time() });
    const messages = convertToLlm(await runner.emitContext(sm.buildSessionContext().messages));
    assert.deepEqual(errors, []);
    assert(messages.some((m) => JSON.stringify(m).includes("<summary>")));
    // SessionManager timestamps cuts with the wall clock. Normalize only
    // transport metadata so identical inputs can be verified byte for byte.
    return { id: c.id, messages: messages.map((m, i) => ({ ...m, timestamp: 1700000000000 + i })) };
  } finally {
    session.dispose();
  }
}
try {
  const results = [];
  for (const c of cases) results.push(await render(c));
  writeFileSync(output, JSON.stringify(results), { mode: 0o600 });
} finally {
  process.chdir(tmpdir());
  rmSync(cwd, { recursive: true, force: true });
}
