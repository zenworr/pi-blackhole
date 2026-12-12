// Explicit opt-in; send only synthetic rendered handoffs (never session logs) to the named accounts.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
const [flag, file, output, ...inputs] = process.argv.slice(2);
assert(
  flag === "--live" && inputs.length,
  "--live cases.json output.jsonl label=rendered.json ...",
);
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const cases = json(file);
const { ModelRuntime } = await import(process.env.PI_SDK || "@earendil-works/pi-coding-agent");
const mr = await ModelRuntime.create();
const hash = (s) => createHash("sha256").update(s).digest("hex");
const seen = new Map(
  existsSync(output)
    ? readFileSync(output, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((s) => {
          const row = JSON.parse(s);
          return [row.key, row.inputHash];
        })
    : [],
);
const systemPrompt =
  "You are resuming a task in Pi. Answer the final question using the conversation provided. Tools are unavailable for this check. Do not invent missing information. Follow the requested response format exactly.";
const queue = [];
const rounds = Number(process.env.REPEATS || 1);
assert(Number.isSafeInteger(rounds) && rounds > 0);
assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
for (const pair of inputs) {
  const [label, path] = pair.split("=");
  const rendered = json(path);
  assert.equal(rendered.length, cases.length);
  for (const c of cases) {
    const orig = rendered.find((x) => x.id === c.id);
    assert(orig);
    for (let trial = 0; trial < rounds; trial++) {
      const letters = "ABCD";
      const messages = structuredClone(orig.messages);
      let expected = c.expected;
      if (c.options) {
        const order = [0, 1, 2, 3].sort((a, b) =>
          hash(`${c.id}|${trial}|${a}`).localeCompare(hash(`${c.id}|${trial}|${b}`)),
        );
        expected = letters[order.indexOf(c.answer)];
        assert(expected);
        const question = messages.findLast(
          (m) => m.role === "user" && m.content?.[0]?.text === c.question,
        );
        assert(question);
        question.content[0].text +=
          "\n" +
          order.map((idx, n) => `${letters[n]}. ${c.options[idx]}`).join("\n") +
          "\nReply with only the letter of the best choice.";
      }
      assert.equal(typeof expected, "string");
      for (const id of ["gpt-6-luna", "gpt-6.3-astra"]) {
        const key = [label, c.id, trial, id].join(":");
        const inputHash = hash(JSON.stringify({ systemPrompt, messages, expected }));
        if (seen.has(key)) {
          assert.equal(seen.get(key), inputHash, "Changed input: use a fresh output file");
          continue;
        }
        queue.push({
          key,
          label,
          id,
          caseId: c.id,
          trial,
          messages,
          expected,
          inputHash,
          choice: !!c.options,
        });
      }
    }
  }
}
queue.sort((a, b) => hash(a.key).localeCompare(hash(b.key)));
const canon = (t) =>
  t
    .trim()
    .replace(/^[`"*]+|[.`"*]+$/g, "")
    .trim()
    .toLowerCase();
async function worker() {
  while (queue.length) {
    const { key, label, id, caseId, trial, messages, expected, inputHash, choice } = queue.shift();
    const model = mr.getModel("openai-codex", id);
    assert.equal(model?.id, id);
    let effort;
    const start = Date.now();
    const reply = await mr.completeSimple(
      model,
      { systemPrompt, messages },
      {
        reasoning: "high",
        cacheRetention: "none",
        signal: AbortSignal.timeout(150000),
        sessionId: randomUUID(),
        onPayload: (p) => {
          effort = p.reasoning?.effort;
        },
      },
    );
    if (reply.stopReason !== "stop")
      throw Error(`${id} ${reply.stopReason}: ${String(reply.errorMessage).slice(0, 130)}`);
    assert.equal(effort, "high", "transport did not confirm high effort");
    const answer = reply.content
      .filter((t) => t.type === "text")
      .map((t) => t.text)
      .join("")
      .trim();
    const row = {
      key,
      label,
      id,
      caseId,
      trial,
      effort,
      inputHash,
      choice,
      formatMiss: choice && !/^[abcd]$/.test(canon(answer)),
      pass: canon(answer) === canon(expected),
      answer,
      expected,
      elapsedMs: Date.now() - start,
      input: reply.usage.input,
      output: reply.usage.output,
    };
    appendFileSync(output, JSON.stringify(row) + "\n", { mode: 0o600 });
    console.log(key, row.pass ? "PASS" : "MISS");
  }
}
try {
  await Promise.all([worker(), worker(), worker()]);
} finally {
  await mr.settleCredentialWrites();
}
