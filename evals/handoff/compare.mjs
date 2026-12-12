// Count independent scenarios, not correlated retries, in the primary score.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const [caseFile, results, oldLabel = "old", newLabel = "new"] = process.argv.slice(2);
const cases = JSON.parse(readFileSync(caseFile, "utf8"));
const rows = readFileSync(results, "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));
const rounds = Number(process.env.REPEATS || 1);
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds % 2 === 1, "Use an odd trial count");
for (const id of ["gpt-6-luna", "gpt-6.3-astra"]) {
  const report = {
    id,
    items: cases.length,
    rounds,
    before: 0,
    after: 0,
    wins: [],
    losses: [],
    missedBoth: [],
    changedTrials: [],
    formatMisses: [],
    correctTrials: [0, 0],
  };
  for (const c of cases) {
    const sample = [oldLabel, newLabel].map((label) =>
      rows
        .filter((r) => r.id === id && r.label === label && r.caseId === c.id)
        .sort((a, b) => a.trial - b.trial),
    );
    for (const [i, rs] of sample.entries()) {
      assert.equal(rs.length, rounds, c.id);
      for (const [n, r] of rs.entries()) {
        assert.equal(r.effort, "high");
        assert.equal(n, r.trial);
        assert.equal(r.expected, sample[0][n].expected);
        if (r.formatMiss) report.formatMisses.push(r.key);
        if (r.pass) report.correctTrials[i]++;
      }
    }
    const [a, b] = sample.map((rs) => rs.filter((r) => r.pass).length);
    if (a !== b) report.changedTrials.push([c.id, a, b]);
    const old = a > rounds / 2,
      updated = b > rounds / 2;
    if (old) report.before++;
    if (updated) report.after++;
    if (!old && updated) report.wins.push(c.id);
    if (old && !updated) report.losses.push(c.id);
    if (!old && !updated) report.missedBoth.push(c.id);
  }
  console.log(JSON.stringify(report));
}
