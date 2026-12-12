/**
 * Normalized block types shared across pi-vcc pipeline.
 *
 * Upstream: https://github.com/sting8k/pi-vcc (src/types.ts)
 * Retains Pi tool identities and nested-call evidence.
 */
export interface FileOps {
  readFiles?: string[];
  modifiedFiles?: string[];
  createdFiles?: string[];
}

export interface NestedToolCalls {
  complete: boolean;
  calls: Array<{
    id: string;
    name: string;
    arguments?: Record<string, unknown>;
    status: "ok" | "error" | "unfinished";
    error?: string;
  }>;
}

export type NormalizedBlock =
  | { kind: "context"; text: string; sourceIndex?: number }
  | { kind: "user"; text: string; sourceIndex?: number }
  | { kind: "assistant"; text: string; sourceIndex?: number }
  | {
      kind: "tool_call";
      toolCallId?: string;
      name: string;
      args: Record<string, unknown>;
      sourceIndex?: number;
    }
  | {
      kind: "tool_result";
      toolCallId?: string;
      nestedCalls?: NestedToolCalls;
      name: string;
      text: string;
      isError: boolean;
      /** Structured details for explicitly recognized user-question tool names. */
      details?: unknown;
      sourceIndex?: number;
    }
  | {
      kind: "bash";
      command: string;
      output: string;
      exitCode: number | undefined;
      sourceIndex?: number;
    }
  | { kind: "thinking"; text: string; redacted: boolean; sourceIndex?: number };
