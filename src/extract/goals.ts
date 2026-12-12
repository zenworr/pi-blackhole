import type { NormalizedBlock } from "../types.js";
import { clip } from "../core/content.js";

export const MAX_GOALS = 10;
// Comparable to the old ten 200-character lines, including references now.
const BUDGET = 2000;
const GAP = " […] ";

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = clip(text, Math.floor((limit - GAP.length) / 2)).trimEnd();
  const tail = text.slice(-(limit - GAP.length - head.length)).replace(/^[\uDC00-\uDFFF]/, "");
  if (text[text.length - tail.length - 1] === " ") return head + GAP + tail;
  const boundary = tail.indexOf(" ");
  return (
    head + GAP + (boundary >= 0 && boundary < tail.length / 5 ? tail.slice(boundary + 1) : tail)
  );
}

/** One attributable excerpt per turn. Do not infer goals, intent or pivots. */
export function extractGoals(blocks: NormalizedBlock[]): string[] {
  const users = blocks.filter((b) => b.kind === "user").filter((b) => b.text.trim());
  if (!users.length) return [];
  // Preserve the originating task (especially delegated work) alongside recent
  // requests. Allocate space only after selecting turns, not to all history.
  const selected = users.length > MAX_GOALS ? [users[0], ...users.slice(1 - MAX_GOALS)] : users;
  return fitQuotes(
    selected.map(
      ({ text, sourceIndex }) =>
        text.trim().replace(/\s+/gu, " ") + (sourceIndex == null ? "" : ` (#${sourceIndex})`),
    ),
  );
}

/** Bind the same budget across repeated compactions, preserving the original
 * assignment and the latest corrections. Do not deduplicate short answers:
 * two identical answers can refer to completely different questions. */
export function fitQuotes(quotes: string[]): string[] {
  const selected = quotes.length > MAX_GOALS ? [quotes[0], ...quotes.slice(1 - MAX_GOALS)] : quotes;
  const turns = selected.map((quote, index) => {
    const ref = quote.match(/ \(#\d+\)$/u)?.[0] ?? "";
    return { text: quote.slice(0, quote.length - ref.length), ref, index };
  });
  // Short replies give their unused share back to longer requests.
  const goals: string[] = [];
  let budget = BUDGET;
  turns.sort((a, b) => a.text.length + a.ref.length - b.text.length - b.ref.length);
  for (const [i, { text, ref, index }] of turns.entries()) {
    const share = Math.floor(budget / (turns.length - i));
    goals[index] = excerpt(text, share - ref.length) + ref;
    budget -= goals[index].length;
  }
  return goals;
}
