# Recall benchmark

Use Node 24 and point `PI_SDK` at Pi 1.10.0's absolute `dist/index.js` path. Run each build in a fresh process. This creates a temporary synthetic session; it does not call a model. Start with 4,096 entries or use 64,000 for the larger test (allow several GiB of RAM).

```sh
node bench.mjs /path/to/old/dist/index.js 64000 > old.jsonl
node bench.mjs ../../dist/index.js 64000 > new.jsonl
```

Compare the query and SHA-256 columns before comparing times. `ms` measures the whole tool call. `maxGapMs` is the largest interval on a 1 ms host-thread timer including dispatch and completion, not a measured TUI frame.

On one Linux run against `d13a5f8` (269.5 MiB), all eight response hashes matched. Worst host gap fell from 5,792 to 28 ms. Cold search took 4,100 → 2,714 ms, a text lookup 2,516 → 47 ms, and the broad search 5,792 → 1,011 ms. Large searches still take time; the main improvement is that Pi can keep responding while they run.
