/** Worker-private, single-session cache. Immutable rows, never filtered
 * results: branch membership and fork ancestry are recomputed on every call.
 * Appends and in-place edits both change the stat tuple; compare each line's
 * bytes before reusing its parse or BM25 lengths. Keep offsets even when the
 * decoded transcript is too large to retain, for cheap #N lookups. */
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync, type BigIntStats } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import { scanSessionLines } from "../core/session-lines.js";
import {
  ForkOrigin,
  forkIndices,
  isCountedMessageEntry,
  messageIdentity,
  type MessageKey,
} from "../core/global-indices.js";
import { renderMessage } from "../core/render-entries.js";
import type { LoadedMessages } from "../core/load-messages.js";
import type { DocumentLengths } from "../core/search-entries.js";

interface Row {
  id: string;
  offset: number;
  size: number;
  digest: string;
  key?: MessageKey;
  lengths: DocumentLengths;
  message?: Message;
}
interface Snapshot {
  path: string;
  sessionId?: string;
  version: string;
  rows: Row[];
  parent?: string;
}
const MAX_ROWS = 100_000;
const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
let last: Snapshot | undefined;

export function fileVersion(st?: BigIntStats) {
  return st ? [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":") : undefined;
}
export function version(path: string) {
  return fileVersion(statSync(path, { bigint: true, throwIfNoEntry: false }));
}
const digest = (line: Buffer) => createHash("sha256").update(line).digest("hex");

function snapshot(
  path: string,
  expectedId?: string,
  allowed?: Set<string>,
  wanted?: Set<number>,
  retry = true,
): Snapshot | undefined {
  function verify(actualId?: string) {
    if (expectedId !== undefined && expectedId !== actualId)
      throw new Error("Session changed during recall; retry.");
  }
  const before = version(path);
  if (!before) {
    last = undefined;
    return;
  }
  const prior = last?.path === path ? last : undefined;
  if (prior?.version === before) {
    verify(prior.sessionId);
    return prior;
  }
  last = undefined;
  let first = true;
  let sessionId: string | undefined;
  let origin: ForkOrigin | undefined;
  const rows: Row[] = [];
  let cursor = 0;
  let errors = 0;
  const missing = scanSessionLines(path, (line) => {
    const offset = cursor;
    cursor += line.length + 1;
    const previous = prior?.rows[rows.length];
    const hash = digest(line);
    // Observe the header and first message again even if bytes match:
    // an edit to the header alone can change whether this is a fork.
    const same =
      rows.length && previous?.digest === hash && origin?.parent === prior?.parent
        ? previous
        : undefined;
    // A broad search needs all selected rows. Decode uncached ones here
    // rather than paying for another read and hash after a growing file scan.
    const needed = (id: string) => !wanted && (!allowed || allowed.has(id));
    if (same && (same.message || !needed(same.id))) {
      rows.push({ ...same, offset });
      return;
    }
    const text = line.toString("utf8");
    if (!text.trim()) return;
    const isHeader = first;
    first = false;
    try {
      const e = JSON.parse(text);
      if (isHeader && e?.type === "session") {
        sessionId = e.id;
        if (e.parentSession) origin = new ForkOrigin(e);
      }
      origin?.observe(e);
      if (!isCountedMessageEntry(e)) return;
      rows.push({
        id: e.id ?? "",
        offset,
        size: line.length,
        digest: hash,
        message: offset + line.length <= MAX_SOURCE_BYTES || needed(e.id) ? e.message : undefined,
        key: same?.key ?? (origin?.parent ? messageIdentity(e) : undefined),
        lengths: same?.lengths ?? {},
      });
    } catch {
      errors++;
    } finally {
      if (isHeader) verify(sessionId);
    }
  });
  if (missing) return;
  verify(sessionId);
  if (errors) console.warn(`blackhole: ${errors} malformed JSONL line(s) in ${path}`);
  // Never publish (or cache) a scan spanning a rewrite or replacement.
  if (version(path) !== before) {
    // Pi can append tool results while we read. Start again from the header,
    // keeping the original session identity and lineage, never a partial scan.
    if (retry) return snapshot(path, expectedId, allowed, wanted, false);
    throw new Error("Session changed during recall; retry.");
  }
  const result = { path, sessionId, version: before, rows, parent: origin?.parent };
  if (rows.length <= MAX_ROWS) last = result;
  return result;
}

/** Read only uncached rows requested by this operation. Verify bytes before
 * rendering, so a concurrent file replacement cannot swap in a sibling. */
function reread(fd: number, row: Row): Message {
  const line = Buffer.allocUnsafe(row.size);
  let pos = 0;
  while (pos < row.size) {
    const n = readSync(fd, line, pos, row.size - pos, row.offset + pos);
    if (!n) break;
    pos += n;
  }
  if (pos !== row.size || digest(line) !== row.digest)
    throw new Error("Session changed during recall; retry.");
  return JSON.parse(line.toString("utf8")).message;
}

export function history(
  { sessionFile: path, sessionId }: { sessionFile: string; sessionId?: string },
  allowed?: Set<string>,
  wanted?: Set<number>,
) {
  const data: LoadedMessages = { rendered: [], rawMessages: [], entryIds: [] };
  const lengths: DocumentLengths[] = [];
  const source = snapshot(path, sessionId, allowed, wanted);
  if (!source) return { ...data, lengths };
  let fd: number | undefined;
  try {
    const indices = source.parent
      ? forkIndices(
          source.rows.map((row) => {
            if (!row.key) throw new Error("Missing fork identity");
            return row.key;
          }),
          source.parent,
        )
      : undefined;
    for (const [i, row] of source.rows.entries()) {
      const index = indices ? indices[i] : i;
      if (
        index === undefined ||
        (allowed && !allowed.has(row.id)) ||
        (wanted && !wanted.has(index))
      )
        continue;
      const message = row.message ?? reread((fd ??= openSync(path, "r")), row);
      const id = String(row.id);
      try {
        data.rendered.push(renderMessage(message, index, id));
      } catch {
        // Match the streaming loader's tolerance for malformed records.
        console.warn(`blackhole: malformed message in ${path}`);
        continue;
      }
      data.rawMessages.push(message);
      data.entryIds.push(id);
      lengths.push(row.lengths);
    }
    return { ...data, lengths };
  } finally {
    if (fd !== undefined) closeSync(fd);
    let retained = 0;
    for (const row of source.rows) {
      if (!row.message) continue;
      retained += row.size;
      if (retained > MAX_SOURCE_BYTES) row.message = undefined;
    }
  }
}
