/**
 * Splits a PostgreSQL, MySQL, or SQLite script into statements. It understands
 * strings, quoted identifiers, comments, dollar quoting, MySQL DELIMITER
 * directives, and the bodies of SQLite triggers and PostgreSQL `BEGIN ATOMIC`
 * functions, which contain semicolons of their own.
 */
export function splitSql(script: string, dialect: 'postgres' | 'mysql' | 'sqlite'): string[] {
  const statements: string[] = [];
  let start = 0;
  let hasContent = false;
  let words: string[] = [];
  let previousWord = '';
  let bodyDepth = 0;
  let position = 0;
  let delimiter = ';';

  const finish = (end: number) => {
    if (hasContent) {
      const text = script.slice(start, end).trim();
      if (text) statements.push(text);
    }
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
    } else if (
      !hasContent &&
      dialect === 'mysql' &&
      /^DELIMITER\s+(\S+)/i.test(script.slice(position, position + 64))
    ) {
      const match = /^DELIMITER\s+(\S+)/i.exec(script.slice(position, position + 64))!;
      delimiter = match[1]!;
      const end = script.indexOf('\n', position);
      position = end === -1 ? script.length : end + 1;
      start = position;
    } else if (script.startsWith('--', position) || (dialect === 'mysql' && char === '#')) {
      const end = script.indexOf('\n', position);
      position = end === -1 ? script.length : end + 1;
    } else if (script.startsWith('/*', position)) {
      // MySQL conditional comments (/*!40101 ... */) are executable statements.
      if (dialect === 'mysql' && script[position + 2] === '!') {
        hasContent = true;
      }
      skipBlockComment();
    } else if (script.startsWith(delimiter, position)) {
      if (bodyDepth === 0) {
        finish(position);
        start = position + delimiter.length;
      }
      position += delimiter.length;
    } else {
      hasContent = true;
      if (char === "'" || char === '"' || ((dialect === 'sqlite' || dialect === 'mysql') && char === '`')) {
        const previous = script[position - 1] ?? '';
        const isEscapeString =
          (dialect === 'mysql' && (char === "'" || char === '"')) ||
          (dialect === 'postgres' &&
            char === "'" &&
            /[eE]/.test(previous) &&
            !/[\w$]/.test(script[position - 2] ?? ''));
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
