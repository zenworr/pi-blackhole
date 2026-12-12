// Offline Pi 1.10.0. Run each build in its own Node process; never open a real session.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bundle = resolve(process.argv[2]);
const count = Number(process.argv[3] || 4096);
assert(Number.isSafeInteger(count) && count >= 100);
const cwd = mkdtempSync(join(tmpdir(), "recall-eval-"));
const agentDir = join(cwd, "agent");
const file = join(cwd, "synthetic.jsonl");
const id = (i) => i.toString(16).padStart(8, "0");
const timestamp = "2025-04-04T15:40:00.000Z";
const message = (i, text) => ({
  role: "toolResult",
  toolCallId: "tool-" + i,
  toolName: "read",
  isError: false,
  timestamp: 1000 + i,
  content: [{ type: "text", text }],
});
function fixture() {
  writeFileSync(
    file,
    JSON.stringify({ type: "session", id: randomUUID(), timestamp, version: 3, cwd }) + "\n",
  );
  const body =
    "const path = example.test(i, 2) // check token in string, return undefined;\n".repeat(54);
  let lines = [];
  for (let i = 0; i < count; i++) {
    const text = (i % 13 === 1 ? "matchneedle " : "") + "entry-" + i + "\n" + body;
    lines.push(
      JSON.stringify({
        type: "message",
        id: id(i),
        parentId: i ? id(i - 1) : null,
        timestamp,
        message: message(i, text),
      }) + "\n",
    );
    if (lines.length === 256 || i + 1 === count) {
      appendFileSync(file, lines.join(""));
      lines = [];
    }
  }
  appendFileSync(
    file,
    JSON.stringify({
      type: "custom",
      customType: "om.observations.recorded",
      id: "ledger",
      parentId: id(count - 1),
      timestamp,
      data: {
        coversUpToId: id(count - 1),
        observations: [
          {
            id: "184fcc752789",
            content: "example",
            sourceEntryIds: [id(66)],
            timestamp,
            relevance: "high",
            tokenCount: 10,
          },
        ],
      },
    }) + "\n",
  );
}

async function measure(tool, sessionManager, query) {
  let last = performance.now(),
    maxGap = 0;
  const tick = () => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  };
  const timer = setInterval(tick, 1);
  const start = performance.now();
  try {
    const result = await tool.execute("bench", { query }, new AbortController().signal, undefined, {
      sessionManager,
    });
    tick();
    const text = result.content[0].text;
    assert(text && !result.isError && !text.startsWith("No matches"));
    console.log(
      JSON.stringify({
        query,
        ms: Math.round(last - start),
        maxGapMs: +maxGap.toFixed(2),
        bytes: statSync(file).size,
        sha256: createHash("sha256").update(text).digest("hex"),
      }),
    );
  } finally {
    clearInterval(timer);
  }
}

process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.HOME = cwd;
process.env.PI_OFFLINE = "1";
process.chdir(cwd);
globalThis.fetch = async () => {
  throw Error("Network disabled for recall benchmark");
};
try {
  const {
    createAgentSession,
    ModelRuntime,
    SessionManager,
    DefaultResourceLoader,
    SettingsManager,
  } = await import(process.env.PI_SDK || "@earendil-works/pi-coding-agent");
  const modelRuntime = await ModelRuntime.create();
  const settingsManager = SettingsManager.inMemory();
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
    model: modelRuntime.getModel("openai", "gpt-4o"),
    modelRuntime,
    cwd,
    agentDir,
    resourceLoader,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    noTools: true,
  });
  try {
    await session.bindExtensions({ mode: "rpc" });
    const recall = session.extensionRunner
      .getAllRegisteredTools()
      .find((t) => t.definition.name === "recall").definition;
    fixture();
    const manager = SessionManager.open(file);
    assert.equal(manager.getBranch().length, count + 1);
    for (const q of ["matchneedle", "entry-20", "#2:text:0:1", "#4", "184fcc752789"])
      await measure(recall, manager, q);
    manager.appendMessage(message(count, "newlyappended"));
    for (const q of ["newlyappended", "check", "matchneedle"]) await measure(recall, manager, q);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
} finally {
  process.chdir(tmpdir());
  rmSync(cwd, { recursive: true, force: true });
}
