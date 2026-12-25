// Line-level TOML reading shared by the Codex config reader and the Codex hook
// installer. Both edit or read single lines of a file the user owns, so neither
// parses the whole document; what they must agree on is where a table starts.

const HEADER = /^\[((?:"(?:\\.|[^"\\])*"|'[^']*'|[^"'#])+)\]\s*(?:#.*)?$/;

/**
 * The text between the brackets of a table header line, or null for any other
 * line. A trailing comment is legal after a header and is not part of it. An
 * array-of-tables header (`[[x]]`) answers `[x]`, which no caller looks for but
 * which still ends the table before it.
 */
export function tomlTableHeader(line: string): string | null {
  return HEADER.exec(line.trim())?.[1].trim() ?? null;
}

/** A scalar value without its quotes or trailing comment; basic strings are unescaped. */
export function tomlScalar(rawValue: string): string {
  const value = rawValue.trim();
  const basic = /^"(?:\\.|[^"\\])*"/.exec(value)?.[0];
  if (basic) {
    try {
      return JSON.parse(basic) as string;
    } catch {
      return basic.slice(1, -1); // a TOML-only escape such as \U0001F600
    }
  }
  const literal = /^'([^']*)'/.exec(value);
  if (literal) return literal[1];
  return value.replace(/\s*#.*$/, '');
}
