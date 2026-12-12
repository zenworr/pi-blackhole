// Control characters are the target of these regexes — the escapes are the
// feature, not accidental literals.
// oxlint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
// oxlint-disable-next-line no-control-regex
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

// Conservative filter for credentials in diagnostic excerpts, not a general redactor.
export const SENSITIVE =
  /(?:password|passwd|secret|bearer\s|authorization["']?\s*:|cookie["']?\s*:|private key|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-|AKIA)[\w-]{10,}|(?:access|refresh|api)[-_ ]?(?:token|key)|--token\b|\b(?:token|authorization|credentials?|pin|otp|passcode|(?:verification|one[- ]time|login|security|recovery) code)\b|token["']?\s*[:=]|:\/\/[^\s/]+@|[\w+=-]{52,})/i;

export const sanitize = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(ANSI_RE, "").replace(CTRL_RE, "");
