import { parentPort } from "node:worker_threads";
import { version } from "./recall-history.js";
import { runRecall, type RecallRequest, type Reply } from "./recall-engine.js";

export type Success = { result: Reply; version?: string };
export type Response = Success | { error: Error };
const port = parentPort;
if (!port) throw new Error("Recall requires a worker port");
port.on("message", (request: RecallRequest) => {
  let response: Response;
  try {
    response = { version: version(request.sessionFile), result: runRecall(request) };
  } catch (error) {
    response = { error: error instanceof Error ? error : new Error(String(error)) };
  }
  port.postMessage(response);
});
