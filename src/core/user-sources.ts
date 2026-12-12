import type { NormalizedBlock } from "../types.js";
import { SENSITIVE } from "./sanitize.js";

// pi-subagents/context.ts prepends this envelope, including nested histories,
// to the same user message as the assignment. A heading alone isn't evidence.
const PARENT = [
  "# Parent Conversation Context",
  "The following is the conversation history from the parent session that spawned you.",
  "Use this context to understand what has been discussed and decided so far.",
  "",
  "",
].join("\n");
const TASK = "\n\n---\n# Your Task (below)\n";

// Match Pi's expansions, not arbitrary XML in a request. @files use absolute
// paths and are concatenated between optional stdin and the actual question.
const SKILL =
  /^<skill name="([^"\n]+)" location="[^\n]+">\nReferences are relative to [^\n]+\.\n\n/;
const FILE = /<file name="((?:\/|[A-Za-z]:[\\/]|\\\\)[^\n]*?)">(?=\n|<\/file>|\[Image[: ])/;

// Payloads are not escaped. Prefer the last host-framed close so a literal
// closing tag in a file/skill can't promote its remaining body into a request.
function afterClose(text: string, pattern: RegExp): number {
  let end = -1;
  for (const match of text.matchAll(pattern)) end = match.index + match[0].length;
  return end;
}

function quoted(before: string): boolean {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if (/^\s*>/.test(line)) return true;
  let fence = "";
  for (const match of before.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*/gm)) {
    if (!fence) fence = match[1];
    else if (match[1].startsWith(fence) && match[0].trim() === match[1]) fence = "";
  }
  return !!fence;
}

/** Keep background available in the brief, not as evidence of user intent. */
export function userSources(blocks: NormalizedBlock[]): NormalizedBlock[] {
  const out: NormalizedBlock[] = [];
  for (const b of blocks) {
    if (b.kind !== "user") {
      out.push(b);
      continue;
    }
    let text = b.text;
    function context(body: string) {
      out.push({ kind: "context", text: body, sourceIndex: b.sourceIndex });
    }
    if (/^\[image: image\/[\w.+-]+\]$/.test(text)) {
      context(text);
      continue;
    }
    if (
      text.startsWith(PARENT) &&
      /^\[(?:User|Assistant|Summary)\]: /.test(text.slice(PARENT.length))
    ) {
      const at = text.lastIndexOf(TASK);
      if (at > PARENT.length) {
        const start = Math.max(PARENT.length, at - 512);
        const tail = text
          .slice(start, at)
          .replace(/^[\uDC00-\uDFFF]/, "")
          .replace(/\s+/gu, " ")
          .replace(/#(?=\d)/g, "№");
        context(
          "Inherited parent history (background only): " +
            (start > PARENT.length ? "… " : "") +
            tail,
        );
        text = text.slice(at + TASK.length).trim();
      }
    }
    const skill = SKILL.exec(text);
    if (skill) {
      const end = afterClose(text, /\n<\/skill>(?=\n\n|$)/g);
      if (end > skill[0].length) {
        // Keep small, complete reference sheets as attributed context. Do not
        // present a clipped rule as complete or parse ambiguous embedded tags.
        const body = text.slice(skill[0].length, end - "\n</skill>".length).trim();
        const reference =
          body && body.length <= 512 && !/<\/?skill\b/i.test(body) && !SENSITIVE.test(body)
            ? " (reference): " + JSON.stringify(body.replace(/\s+/gu, " "))
            : "";
        context("Skill invoked: " + skill[1].slice(0, 120) + reference);
        text = text.slice(end).trim();
      }
    }
    const file = FILE.exec(text);
    if (file && !quoted(text.slice(0, file.index))) {
      const end = afterClose(text, /(?:\n|">|\])<\/file>(?=\n|$)/g);
      if (end >= file.index + file[0].length) {
        context("Attachments (first): " + file[1].slice(0, 180));
        text = (text.slice(0, file.index) + text.slice(end)).trim();
      }
    }
    if (text) out.push(text === b.text ? b : { ...b, text });
  }
  return out;
}
