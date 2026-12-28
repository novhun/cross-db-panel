import { badRequest } from './errors.js';

/** Reads one command per line, with redis-cli quoting. Lines starting with # are comments. */
export function parseRedisScript(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map(parseLine);
}

function parseLine(line: string): string[] {
  const words: string[] = [];
  const pattern = /\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"']+))(?=\s|$)/y;
  while (pattern.lastIndex < line.length) {
    const start = pattern.lastIndex;
    const match = pattern.exec(line);
    if (!match) throw badRequest(`Unbalanced quotes in: ${line.slice(start).trim().slice(0, 60)}`);
    if (match[1] !== undefined) words.push(unescape(match[1]));
    else if (match[2] !== undefined) words.push(match[2].replace(/\\'/g, "'"));
    else words.push(match[3]!);
  }
  return words;
}

function unescape(text: string): string {
  const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', a: '\x07' };
  return text.replace(/\\(?:x([0-9a-fA-F]{2})|(.))/g, (_, hex: string | undefined, char: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : (simple[char] ?? char),
  );
}
