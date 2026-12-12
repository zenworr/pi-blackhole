import { homedir } from "node:os";

/** A small literal shell lexer for evidence extraction, not an interpreter.
 * Keep quoted separators, comments and heredoc bodies out of command heads.
 * No substitutions, aliases or expansion are evaluated. */
export function shellSegments(command: string, { keepCompletePrefix = false } = {}) {
  const segments: { words: string[]; after: string }[] = [];
  const incomplete = () => (keepCompletePrefix ? segments : []);
  let words: string[] = [];
  let word = "";
  let quote = "";
  let quotedWord = false;
  let quotedRedirect = false;
  const heredocs: string[] = [];
  const flush = () => {
    // Quoted redirection syntax is data, never a write target.
    if (word || quotedWord) words.push(quotedRedirect ? "" : word);
    quotedRedirect = false;
    quotedWord = false;
    word = "";
  };
  const finish = (after: string) => {
    flush();
    if (words.length) segments.push({ words, after });
    words = [];
  };
  for (const line of command.split(/\r?\n/)) {
    if (heredocs.length) {
      if (line.trim() === heredocs[0]) heredocs.shift();
      continue;
    }
    let continued = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === "\\" && quote !== "'") {
        if (++i === line.length) continued = true;
        else word += line[i];
      } else if (quote) {
        if (c === quote) quote = "";
        else {
          if (c === ">" && (!word || word === "2")) quotedRedirect = true;
          word += c;
        }
      } else if (c === '"' || c === "'") {
        quote = c;
        quotedWord = true;
      } else if (c === "#" && !word) {
        break;
      } else if (/\s/.test(c)) {
        flush();
      } else if (c === "<" && line[i + 1] === "<") {
        const match = line.slice(i).match(/^<<-?\s*(["']?)([\w.-]+)\1/);
        if (match) heredocs.push(match[2]);
        word += "<<";
        i++;
      } else if (
        c === "~" &&
        !word &&
        !quotedWord &&
        (line[i + 1] === "/" || !line[i + 1] || /\s/.test(line[i + 1]))
      ) {
        word = homedir();
      } else if (c === "&" && line[i + 1] === ">") {
        flush();
        // Both streams go to the same target. Treat it as one output redirect.
        word = ">";
        i++;
      } else if (c === "$" && line[i + 1] === "(") {
        // Never interpret commands inside substitution as observed actions.
        // Keep simple substitutions as dynamic operands, decline complex ones.
        const end = line.indexOf(")", i + 2);
        if (end < 0 || /[('"`\\]/.test(line.slice(i + 2, end))) return incomplete();
        word += "$()";
        i = end;
      } else if (c === "`") {
        const end = line.indexOf("`", i + 1);
        if (end < 0 || line.slice(i + 1, end).includes("\\")) return incomplete();
        word += "$()";
        i = end;
      } else if (c === "&" && word.endsWith(">")) {
        word += c;
      } else if (";|&()".includes(c)) {
        const doubled = (c === "|" || c === "&") && line[i + 1] === c;
        finish(doubled ? c + c : c);
        if (doubled) i++;
      } else {
        word += c;
      }
    }
    if (continued) continue;
    if (quote) word += "\n";
    else finish(";");
  }
  return segments;
}
