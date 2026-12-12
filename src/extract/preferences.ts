import type { NormalizedBlock } from "../types.js";

// Recent messages already retain corrections, requests and questions. Promote
// only explicit preference or standing-instruction forms. Keep the whole turn:
// an isolated line can lose a condition, quotation or subsequent reversal.
const STANDING =
  /^(?:(?:I|we) (?:generally )?prefer\s+(?!(?:option|this|that|the \w+ one)\b)|(?:please )?(?:always|never)\s+(?:use|do|run|prefer|keep|make|format|write|add|set|put|prefix|start|include|append|push|commit|ignore|remove|delete|deploy|check|ask|report|avoid)\b|(?:from now on|going forward)[, ]+|(?:以后|今后|始终|记住(?!了|吧|哦)).)/i;
const REQUEST = /^(?:can|could|would) you (?:please )?(?:always|never)\s+/i;
const TEMPORARY =
  /\b(?:today|for now|(?:for|in|on) this(?! (?:project|repo|repository|codebase|workspace)\b)|this time|just once)\b|这次|暂时/i;
const OPENER = /^(?:thanks|thank you|ok(?:ay)?|great|sure|hey|hi)[!.,]*\s+/i;
const NEVER = /^(?:please )?(?:don['’]t|do not) ever \p{L}/iu;
// Without explicit future scope, only accept a standalone style prohibition,
// not arbitrary requests like “please don't use that branch”.
const STYLE =
  /^please (?:don['’]t|do not) use (?:emojis?|emoticons?|abbreviations|acronyms|jargon|slang|markdown|bullet points|exclamation marks|em dashes)[.!]?$/i;

function standing(text: string): boolean {
  if (/[:：]$/.test(text) || TEMPORARY.test(text)) return false;
  if (REQUEST.test(text)) return true;
  return (
    (STANDING.test(text) || NEVER.test(text) || STYLE.test(text)) &&
    !/[?？]|为什么|怎么|如何|什么|哪里|哪儿|哪个|哪些|怎样|咋/.test(text)
  );
}

export function extractPreferences(blocks: NormalizedBlock[]): string[] {
  const prefs = new Map<string, string>();
  for (let i = blocks.length - 1; i >= 0 && prefs.size < 10; i--) {
    const b = blocks[i];
    if (b.kind !== "user") continue;
    const raw = b.text.trim();
    if (!raw || raw.length > 200) continue;
    // Ignore a greeting only for detection. Require every remaining line to
    // stand on its own, so examples and qualifications aren't stripped away.
    const lines = raw
      .replace(OPENER, "")
      .split(/[\r\n]+/)
      .map((line) => line.trim().replace(/\s+/gu, " "));
    if (!lines.every(standing)) continue;
    const text = raw.replace(/\s+/gu, " ");
    const key = text.toLowerCase();
    if (!prefs.has(key))
      prefs.set(key, text + (b.sourceIndex == null ? "" : " (#" + b.sourceIndex + ")"));
  }
  return [...prefs.values()].reverse();
}

export function dedupPreferencesAgainstGoals(prefs: string[], goals: string[]): string[] {
  const norm = (s: string) =>
    s
      .trim()
      .replace(/\s+\(#\d+\)$/u, "")
      .replace(/\s+/gu, " ")
      .toLowerCase();
  const goalSet = new Set(goals.map(norm));
  return prefs.filter((p) => !goalSet.has(norm(p)));
}
