/**
 * Splits a PostgreSQL or SQLite script into statements. It understands
 * strings, quoted identifiers, comments, dollar quoting, and the bodies of
 * SQLite triggers and PostgreSQL `BEGIN ATOMIC` functions, which contain
 * semicolons of their own.
 */
export function splitSql(script: string, dialect: 'postgres' | 'sqlite'): string[] {
  const statements: string[] = [];
  let start = 0;
  let hasContent = false;
  let words: string[] = [];
  let previousWord = '';
  let bodyDepth = 0;
  let position = 0;

  const finish = (end: number) => {
    if (hasContent) statements.push(script.slice(start, end).trim());
    hasContent = false;
    words = [];
    previousWord = '';
    bodyDepth = 0;
  };

  const skipQuoted = (quote: string, backslashEscapes: boolean) => {
    position++;
    while (position < script.length) {
      const char = script[position];
      if (backslashEscapes && char === '\\') {
        position += 2;
      } else if (char === quote) {
        if (script[position + 1] !== quote) break;
        position += 2;
      } else {
        position++;
      }
    }
    position++;
  };

  const skipBlockComment = () => {
    let depth = 1;
    position += 2;
    while (position < script.length && depth > 0) {
      if (script.startsWith('*/', position)) {
        depth--;
        position += 2;
      } else if (dialect === 'postgres' && script.startsWith('/*', position)) {
        depth++;
        position += 2;
      } else {
        position++;
      }
    }
  };

  const readWord = (word: string) => {
    if (words.length < 4) words.push(word);
    const isTrigger = dialect === 'sqlite' && words[0] === 'CREATE' && words.includes('TRIGGER');
    if (bodyDepth === 0) {
      if ((isTrigger && word === 'BEGIN') || (dialect === 'postgres' && previousWord === 'BEGIN' && word === 'ATOMIC')) {
        bodyDepth = 1;
      }
    } else if (word === 'CASE') {
      bodyDepth++;
    } else if (word === 'END') {
      bodyDepth--;
    }
    previousWord = word;
  };

  while (position < script.length) {
    const char = script[position]!;
    if (/\s/.test(char)) {
      position++;
    } else if (script.startsWith('--', position)) {
      const end = script.indexOf('\n', position);
      position = end === -1 ? script.length : end + 1;
    } else if (script.startsWith('/*', position)) {
      skipBlockComment();
    } else if (char === ';') {
      if (bodyDepth === 0) {
        finish(position);
        start = position + 1;
      }
      position++;
    } else {
      hasContent = true;
      if (char === "'" || char === '"' || (dialect === 'sqlite' && char === '`')) {
        const previous = script[position - 1] ?? '';
        const isEscapeString =
          dialect === 'postgres' &&
          char === "'" &&
          /[eE]/.test(previous) &&
          !/[\w$]/.test(script[position - 2] ?? '');
        skipQuoted(char, isEscapeString);
      } else if (dialect === 'sqlite' && char === '[') {
        const end = script.indexOf(']', position);
        position = end === -1 ? script.length : end + 1;
      } else if (dialect === 'postgres' && char === '$') {
        const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(script.slice(position, position + 130))?.[0];
        if (tag) {
          const end = script.indexOf(tag, position + tag.length);
          position = end === -1 ? script.length : end + tag.length;
        } else {
          position++;
        }
      } else if (/[A-Za-z_\u0080-\uffff]/.test(char)) {
        const from = position;
        while (position < script.length && /[\w$\u0080-\uffff]/.test(script[position]!)) position++;
        readWord(script.slice(from, position).toUpperCase());
      } else {
        position++;
      }
    }
  }
  finish(script.length);
  return statements;
}
