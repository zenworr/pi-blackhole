/**
 * Session-global message indices — the single definition of the `#N` index space.
 *
 * Ordinary sessions count messages across all windows and branches in file
 * order. A fork keeps those numbers for inherited messages and uses stable
 * non-positional numbers for its own tail. Recall and summaries share the rule.
 *
 * Created for the summary/recall index-space fix; not ported from upstream.
 */
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { scanSessionEntries } from "./session-lines.js";

/** Entries counted by the global `#N` index: persisted message entries. */
export const isCountedMessageEntry = (entry: any): boolean =>
  entry?.type === "message" && entry.message != null;

interface Header {
  parentSession?: string;
  timestamp?: string;
}

// parentSession records ordinary SDK parentage too. Only a copied first
// message can predate the header. On a timestamp tie, Pi Subagents writes
// <agent>#<UUID prefix> before its first prompt. Otherwise assume a fork.
export class ForkOrigin {
  parent?: string;
  private resolved = false;
  private namedWorker = false;

  constructor(private header?: Header | null) {}

  observe(entry: { type?: string; timestamp?: string; name?: string }): void {
    if (this.resolved || !this.header?.parentSession) return;
    if (
      entry?.type === "session_info" &&
      typeof entry.name === "string" &&
      /^.+#[a-f0-9]{8}$/i.test(entry.name)
    ) {
      this.namedWorker = true;
    }
    if (!isCountedMessageEntry(entry)) return;
    this.resolved = true;
    const started = Date.parse(this.header.timestamp ?? "");
    const first = Date.parse(entry.timestamp ?? "");
    if (first > started || (first === started && this.namedWorker)) return;
    this.parent = this.header.parentSession;
  }
}

interface MessageEntry {
  id?: string;
  timestamp?: string;
  message: unknown;
}

// Pi copies a subsequence of the parent (with labels and parentId rewritten),
// retaining entry IDs, timestamps and message bodies. Verify the copied prefix
// at EVERY hop. Never add a parent message to the searchable corpus.
function originalPositions(parent: string, keys: MessageKey[]): number[] {
  const visited = new Set<string>();
  let count = keys.length;
  try {
    while (count && isAbsolute(parent) && parent.endsWith(".jsonl")) {
      const file = realpathSync(parent);
      if (visited.has(file) || !statSync(file).isFile()) break;
      visited.add(file);
      let first = true;
      let origin: ForkOrigin | undefined;
      let ordinal = 0;
      const positions: number[] = [];
      const scan = scanSessionEntries(file, (entry) => {
        if (first) {
          first = false;
          if (entry?.type === "session") origin = new ForkOrigin(entry);
          return;
        }
        origin?.observe(entry);
        if (!origin || !isCountedMessageEntry(entry)) return;
        if (
          positions.length < count &&
          entry.id &&
          entry.id === keys[positions.length].id &&
          messageIdentity(entry).digest === keys[positions.length].digest
        ) {
          positions.push(ordinal);
        }
        ordinal++;
      });
      if (!origin || scan.parseErrors) break;
      if (!origin.parent) return positions;
      parent = origin.parent;
      count = positions.length;
    }
  } catch {
    // Moved, inaccessible, or malformed ancestry: never guess a root position.
  }
  return [];
}

export interface MessageKey {
  id?: string;
  digest: string;
}

export function messageIdentity(entry: MessageEntry): MessageKey {
  return {
    id: entry.id,
    digest: createHash("sha256")
      .update(JSON.stringify([entry.id, entry.timestamp, entry.message]))
      .digest("hex"),
  };
}

/**
 * A parent's length is not a stable offset: it may keep growing independently.
 * Reserve the upper half of the safe integer space for fork-local messages,
 * using 52 bits of their identity. A repeated fork or missing ancestor cannot
 * reassign a dropped positional reference to an unrelated tail message.
 * Ambiguous numbers are not addressable, even under a lineage filter.
 */
export function forkIndices(keys: MessageKey[], parent: string): (number | undefined)[] {
  const inherited = originalPositions(parent, keys);
  const indices = keys.map(
    (key, i) => inherited[i] ?? 2 ** 52 + Number.parseInt(key.digest.slice(0, 13), 16),
  );
  const seen = new Set<number>();
  const ambiguous = new Set<number>();
  for (const index of indices) {
    if (seen.has(index)) ambiguous.add(index);
    seen.add(index);
  }
  return indices.map((index) => (ambiguous.has(index) ? undefined : index));
}

/**
 * Map session entry ids to their public message numbers.
 *
 * Entries without a usable id are still counted (they occupy an index) but
 * produce no map entry. Duplicate ids are ambiguous — dropped fail-closed so
 * callers emit no ref instead of a wrong one (mirrors tool-output-budget).
 */
export const buildGlobalIndexById = (
  entries: readonly any[],
  header: Header | null | undefined = entries[0]?.type === "session" ? entries[0] : undefined,
): Map<string, number> => {
  const origin = new ForkOrigin(header);
  if (header?.parentSession) {
    for (const entry of entries) {
      origin.observe(entry);
      if (isCountedMessageEntry(entry)) break;
    }
  }
  const indices = origin.parent
    ? forkIndices(entries.filter(isCountedMessageEntry).map(messageIdentity), origin.parent)
    : undefined;
  const byId = new Map<string, number>();
  const ambiguous = new Set<string>();
  let messageIndex = 0;
  for (const entry of entries) {
    if (!isCountedMessageEntry(entry)) continue;
    const id = entry?.id;
    if (typeof id === "string" && id.length > 0) {
      if (byId.has(id) || ambiguous.has(id)) {
        byId.delete(id);
        ambiguous.add(id);
      } else {
        const index = indices ? indices[messageIndex] : messageIndex;
        if (index !== undefined) byId.set(id, index);
      }
    }
    messageIndex++;
  }
  return byId;
};

/**
 * Build the same map by parsing a session JSONL file. Malformed lines are
 * skipped silently (load-messages already warns). Returns undefined when the
 * file cannot be read.
 */
export const loadGlobalIndexById = (sessionFile: string): Map<string, number> | undefined => {
  // Streamed like load-messages (upstream pi-vcc #26): no whole-file string.
  const entries: any[] = [];
  const scan = scanSessionEntries(sessionFile, (entry) => {
    entries.push(entry);
  });
  if (scan.missing) return undefined;
  return buildGlobalIndexById(entries);
};
