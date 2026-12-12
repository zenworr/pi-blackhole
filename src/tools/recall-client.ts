import fsPromises from "node:fs/promises";
import { fileVersion } from "./recall-history.js";
import { Worker } from "node:worker_threads";
import type { RecallRequest } from "./recall-engine.js";
import type { Response, Success } from "./recall-worker.js";

// Source and Git installs run the same Pi-independent bundle. This is native
// Node, not Jiti: don't inherit --import/--loader or resolve a second Pi SDK.
const filename = new URL(
  import.meta.url.endsWith(".ts") ? "../../dist/recall-worker.mjs" : "./recall-worker.mjs",
  import.meta.url,
);
const IDLE_MS = 20_000;
type Job = {
  request: RecallRequest;
  signal: AbortSignal;
  resolve: (result: Success) => void;
  reject: (error: unknown) => void;
  cancel: () => void;
};

// One lane per installed bundle across Jiti activations. Serializing CPU work
// here bounds memory independently of Pi's concurrent tool/agent count. Only
// the active request enters the worker; cancellation can interrupt even a
// pathological synchronous regexp without losing any queued request.
class Lane {
  private queue = new Set<Job>();
  private worker?: Worker;
  private active?: Job;
  private idle?: NodeJS.Timeout;
  private stopping?: Promise<void>;

  run(request: RecallRequest, signal: AbortSignal): Promise<Success> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const job: Job = {
        request,
        signal,
        resolve,
        reject,
        cancel: () => {
          if (this.active === job) {
            this.active = undefined;
            this.retire();
          } else this.queue.delete(job);
          reject(signal.reason);
        },
      };
      signal.addEventListener("abort", job.cancel, { once: true });
      this.queue.add(job);
      this.pump();
    });
  }

  private retire() {
    clearTimeout(this.idle);
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    this.stopping = worker.terminate().then(() => {
      this.stopping = undefined;
      this.pump();
    });
  }

  closeIfIdle() {
    if (!this.active && !this.queue.size) this.retire();
    return this.stopping;
  }

  private finish(worker: Worker, response: Response) {
    if (worker !== this.worker) return;
    const job = this.active;
    if (!job) return;
    this.active = undefined;
    job.signal.removeEventListener("abort", job.cancel);
    if ("error" in response) job.reject(response.error);
    else job.resolve(response);
    this.pump();
  }

  private start() {
    const worker = new Worker(filename, { execArgv: [] });
    worker.on("message", (response: Response) => this.finish(worker, response));
    const fail = (error: unknown) => {
      if (worker !== this.worker) return;
      const job = this.active;
      this.active = undefined;
      this.retire();
      job?.signal.removeEventListener("abort", job.cancel);
      job?.reject(error);
    };
    worker.on("error", fail);
    worker.on("messageerror", fail);
    worker.on("exit", (code) => fail(new Error(`Recall worker exited (${code})`)));
    return worker;
  }

  private pump() {
    if (this.active || this.stopping) return;
    clearTimeout(this.idle);
    for (const job of this.queue) {
      this.queue.delete(job);
      try {
        const worker = (this.worker ??= this.start());
        worker.ref();
        worker.postMessage(job.request);
        this.active = job;
        return;
      } catch (error) {
        job.signal.removeEventListener("abort", job.cancel);
        job.reject(error);
      }
    }
    if (!this.worker) {
      if (shared[key] === this) delete shared[key];
      return;
    }
    this.worker.unref();
    this.idle = setTimeout(() => this.retire(), IDLE_MS);
    this.idle.unref();
  }
}
const key = Symbol.for("pi-blackhole:recall-worker:v1:" + filename.href);
const shared: typeof globalThis & { [key]?: Lane } = globalThis;
export async function runAsync(request: RecallRequest, signal: AbortSignal) {
  // Validate again after IPC: the file may have been replaced while ranking
  // or before message delivery. Re-run once for a legitimate concurrent append.
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const response = await (shared[key] ??= new Lane()).run(request, signal);
    if (request.sessionId === undefined) return response.result;
    const st = await fsPromises
      .stat(request.sessionFile, { bigint: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
    signal.throwIfAborted();
    if (fileVersion(st) === response.version) return response.result;
  }
  throw new Error("Session changed during recall; retry.");
}
export function closeIfIdle() {
  return shared[key]?.closeIfIdle();
}
