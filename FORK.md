# The zenworr fork

```sh
pi install git:github.com/zenworr/pi-blackhole@pi-package
```

This branch follows [k0valik/pi-blackhole](https://github.com/k0valik/pi-blackhole) `main`. Use only one Blackhole package at a time. The npm package is upstream.

- Compaction follows Pi’s context edits and keeps visible notifications and branch summaries at the chosen boundary. Forks preserve inherited recall references when their source can be verified.
- Parallel sessions reuse the parsed Pi launcher and package metadata. Changes to host files invalidate the cache. Each session still gets its own runtime.
- Custom footers can request the current threshold with `pi-blackhole:threshold:request:v1` and `{ sessionId }`. The `pi-blackhole:threshold:changed:v1` event carries `{ sessionId, threshold }` on startup and on request. An absent threshold leaves Pi’s native display in charge.
- Pi loads the checked-in `dist/index.js` through its own module loader, not a second Pi SDK from development dependencies. After changing source, run `pnpm build` and `pnpm verify` and include the rebuilt bundle.

Every six hours, **Sync upstream** tests a clean merge before advancing `pi-package`. Conflicts and workflow changes need review. The write job reproduces the tested tree without running merged code and triggers CI on the published revision. CI checks the pinned build, exercises the shipped extension on Pi 0.85.1, and typechecks and tests against current Pi. No npm publishing or automatic deployment.
