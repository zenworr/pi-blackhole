# Handoff evaluation

Does an agent given only the compacted conversation and retained messages make the right next decision? The fixtures are synthetic. `dev.json` is for iteration. `transfer.json` was written separately and reviewed against the original histories before the first comparison. Treat it as a regression suite once seen. `confirmation.json` is a second, independent 16-case set of exact short answers, authored without access to the code, earlier cases or their scores. It was kept blind for the next iteration. `final.json` adds 24 independently authored cases. Three fixtures were corrected after the first run to use real Pi parent headings and nested-call status fields; their reruns count only as regression data. `sealed.json` is the last independent set: 20 unseen cases split evenly between user scope, standard tools, custom or batched tools, multi-cut reasoning and controls.

Use Node 24 and set `PI_SDK` to the absolute path of Pi 1.10.0's `dist/index.js`. The renderer uses the real built extension and Pi's compaction/context hooks with fixed cut points, memory off and a temporary profile. It never executes the example commands. Run from this directory, outside the user's session tree:

```sh
export REPEATS=3
node render.mjs transfer.json /path/to/old/dist/index.js /tmp/old.json
node render.mjs transfer.json ../../dist/index.js /tmp/new.json
# Opt-in: makes 240 requests on your configured OpenAI Codex plan. Use only synthetic inputs.
node score.mjs --live transfer.json /tmp/results.jsonl old=/tmp/old.json new=/tmp/new.json
node compare.mjs transfer.json /tmp/results.jsonl
```

Use fresh output paths; resume an interrupted run with the same rendered inputs. No answer key, condition, transcript outside the fixture, agent tools or judge is provided to a model. Each independent request uses high reasoning, checked at the transport, with one of two models (GPT-6 Luna and GPT-6.3 Astra). Option order changes across trials but is paired across both models and conditions. Strict case-insensitive exact match ignores surrounding quotes, backticks, emphasis and trailing periods. Invalid choices count as misses. Inspect deviations separately.

**Predeclared criterion:** the main endpoint is correct on at least two of three trials per scenario, separately per model. Compare paired changes on the same 20 items. Require at least three more correct scenarios per model and no majority-correct baseline case lost. Report wins, losses, raw correct trials and any format errors. Inspect the remaining failures against the original history. Do not select trials, alter a key, or tune on the test and still call it blind. The cases stress difficult boundaries, not a random sample of usage. For the 16 confirmation, 24 final and 20 sealed scenarios use the same rule (three net additional correct scenarios per model, no majority regression), replacing `transfer.json` in the commands. Also check offline regressions and size, tool-result fidelity, [recall correctness and responsiveness](../recall/README.md), and the actual one-request compaction cue independently of model scores.

## Results against `d13a5f8`

The last **unseen** test (`sealed.json`) improved from **11/20 to 15/20** on both models. Each gained the same four scenarios and lost none; raw trials were 33/60 → 45/60 per model, with no format errors. Both missed two cases requiring original read contents and three requiring unretained custom-tool data or batch targets. In an actual session, use `recall` to recover omitted details.

The earlier sets informed changes. On first exposure the 20-case set lost one net scenario per model, the 16-case set gained two, and the 24-case set tied. Those runs did not meet the criterion. After correcting the three fixture representations and improving evidence selection, the **regression** scores were:

| Cases            | Luna (scenarios; trials) | Astra (scenarios; trials) |
| ---------------- | ------------------------ | ------------------------- |
| transfer, 20     | 14 → 18; 42 → 54         | 16 → 19; 48 → 58          |
| confirmation, 16 | 12 → 15; 35 → 45         | 12 → 15; 36 → 45          |
| final, 24        | 16 → 23; 47 → 68         | 16 → 23; 48 → 69          |

No majority losses on these reruns. Only `u6r` had format misses (Luna 3 → 3, Astra 2 → 1). Reruns reused identical inputs by hash and re-scored changes. The shipping build reproduced all model-facing messages; timestamp metadata was normalized. The small curated sets demonstrate particular improvements, not a population-wide accuracy estimate.
