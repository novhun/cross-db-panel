import { BSONRegExp, Decimal128, Double, Int32, Long, ObjectId, Timestamp, UUID, Binary } from 'mongodb';
import { badRequest } from './errors.js';

/** One `db.<collection>.<method>(...).<modifier>(...)` statement. */
export interface MongoStatement {
  /** Null for `db.method(...)`. */
  collection: string | null;
  method: string;
  args: unknown[];
  modifiers: { name: string; args: unknown[] }[];
  text: string;
}

const CONSTRUCTORS: Record<string, (args: unknown[]) => unknown> = {
  ObjectId: ([id]) => (id === undefined ? new ObjectId() : new ObjectId(String(id))),
  ISODate: ([value]) => toDate(value),
  Date: ([value]) => toDate(value),
  NumberInt: ([value]) => new Int32(Number(value)),
  Int32: ([value]) => new Int32(Number(value)),
  NumberLong: ([value]) => Long.fromString(String(value)),
  Long: ([value]) => Long.fromString(String(value)),
  NumberDecimal: ([value]) => Decimal128.fromString(String(value)),
  Decimal128: ([value]) => Decimal128.fromString(String(value)),
  Double: ([value]) => new Double(Number(value)),
  UUID: ([value]) => (value === undefined ? new UUID() : new UUID(String(value))),
  Timestamp: ([t, i]) => new Timestamp({ t: Number(t), i: Number(i ?? 0) }),
  BinData: ([subtype, data]) => new Binary(Buffer.from(String(data), 'base64'), Number(subtype)),
  RegExp: ([pattern, flags]) => new BSONRegExp(String(pattern), flags === undefined ? '' : String(flags)),
};

function toDate(value: unknown): Date {
  const date = value === undefined ? new Date() : new Date(value as string | number);
  if (Number.isNaN(date.getTime())) throw badRequest(`"${String(value)}" is not a valid date`);
  return date;
}

/**
 * Reads the subset of mongosh syntax people type into a query window: calls
 * with literal arguments. Nothing is evaluated, so there is no way to run
 * JavaScript on the API server.
 */
class Parser {
  private position = 0;

  constructor(private readonly source: string) {}

  private fail(expected: string): never {
    const line = this.source.slice(0, this.position).split('\n').length;
    const found = this.position < this.source.length ? `"${this.source[this.position]}"` : 'the end';
    throw badRequest(`Line ${line}: expected ${expected} but found ${found}`);
  }

  private skipSpace(): void {
    const match = /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/.exec(this.source.slice(this.position));
    if (match) this.position += match[0].length;
  }

  private peek(): string {
    this.skipSpace();
    return this.source[this.position] ?? '';
  }

  private accept(char: string): boolean {
    if (this.peek() !== char) return false;
    this.position++;
    return true;
  }

  private expect(char: string): void {
    if (!this.accept(char)) this.fail(`"${char}"`);
  }

  private match(pattern: RegExp): string | null {
    const sticky = new RegExp(pattern.source, 'y');
    sticky.lastIndex = this.position;
    const found = sticky.exec(this.source)?.[0];
    if (found === undefined) return null;
    this.position += found.length;
    return found;
  }

  private identifier(): string {
    this.skipSpace();
    return this.match(/[A-Za-z_$][\w$]*/) ?? this.fail('a name');
  }

  parseScript(): MongoStatement[] {
    const statements: MongoStatement[] = [];
    for (;;) {
      while (this.accept(';'));
      if (this.peek() === '') return statements;
      statements.push(this.statement());
    }
  }

  parseSingleValue(): unknown {
    const value = this.value();
    if (this.peek() !== '') this.fail('the end');
    return value;
  }

  private statement(): MongoStatement {
    const start = this.position;
    if (this.identifier() !== 'db') {
      this.position = start;
      this.fail('a statement such as db.users.find({})');
    }
    const calls: { name: string; args: unknown[] }[] = [];
    const path: string[] = [];
    for (;;) {
      if (this.accept('.')) path.push(this.identifier());
      else if (path.length === 0 && calls.length === 0 && this.accept('[')) {
        path.push(this.string());
        this.expect(']');
      } else if (this.peek() === '(') {
        const name = path.pop();
        if (!name) this.fail('a method name');
        calls.push({ name, args: this.args() });
        if (name === 'getCollection' && calls.length === 1 && path.length === 0) {
          path.push(String(calls.pop()!.args[0]));
          continue;
        }
        if (calls.length > 1 && path.length > 0) this.fail('a method call');
        if (calls.length === 1) break;
      } else {
        this.fail('a method call');
      }
    }
    const collection = path.length > 0 ? path.join('.') : null;
    while (this.accept('.')) calls.push({ name: this.identifier(), args: this.args() });
    const [first, ...modifiers] = calls;
    return {
      collection,
      method: first!.name,
      args: first!.args,
      modifiers,
      text: this.source.slice(start, this.position).trim(),
    };
  }

  private args(): unknown[] {
    this.expect('(');
    const args: unknown[] = [];
    while (!this.accept(')')) {
      args.push(this.value());
      if (!this.accept(',') && this.peek() !== ')') this.fail('"," or ")"');
    }
    return args;
  }

  private value(): unknown {
    const char = this.peek();
    if (char === '{') return this.object();
    if (char === '[') return this.array();
    if (char === '"' || char === "'" || char === '`') return this.string();
    if (char === '/') return this.regex();
    const number = this.match(/[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)/);
    if (number !== null) {
      const value = Number(number);
      return /^[+-]?\d+$/.test(number) && !Number.isSafeInteger(value) ? Long.fromString(number) : value;
    }
    let name = this.identifier();
    if (name === 'true') return true;
    if (name === 'false') return false;
    if (name === 'null') return null;
    if (name === 'undefined') return undefined;
    if (name === 'new') name = this.identifier();
    const construct = Object.hasOwn(CONSTRUCTORS, name) ? CONSTRUCTORS[name] : undefined;
    if (!construct) throw badRequest(`"${name}" is not supported here. Use literal values.`);
    try {
      return construct(this.args());
    } catch (error) {
      throw badRequest(`${name}: ${(error as Error).message}`);
    }
  }

  private object(): Record<string, unknown> {
    this.expect('{');
    const entries: [string, unknown][] = [];
    while (!this.accept('}')) {
      const char = this.peek();
      const key =
        char === '"' || char === "'" ? this.string() : (this.match(/\d+/) ?? this.identifier());
      this.expect(':');
      entries.push([key, this.value()]);
      if (!this.accept(',') && this.peek() !== '}') this.fail('"," or "}"');
    }
    // fromEntries defines properties, so a "__proto__" key stays plain data.
    return Object.fromEntries(entries);
  }

  private array(): unknown[] {
    this.expect('[');
    const items: unknown[] = [];
    while (!this.accept(']')) {
      items.push(this.value());
      if (!this.accept(',') && this.peek() !== ']') this.fail('"," or "]"');
    }
    return items;
  }

  private string(): string {
    const quote = this.peek();
    if (!['"', "'", '`'].includes(quote)) this.fail('a string');
    this.position++;
    let text = '';
    for (;;) {
      const char = this.source[this.position];
      if (char === undefined) this.fail(`a closing ${quote}`);
      this.position++;
      if (char === quote) return text;
      if (char !== '\\') {
        text += char;
        continue;
      }
      const escape = this.source[this.position++] ?? '';
      const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0', '\n': '' };
      if (escape === 'u' || escape === 'x') {
        const digits = this.match(escape === 'u' ? /[0-9a-fA-F]{4}/ : /[0-9a-fA-F]{2}/) ?? this.fail('hex digits');
        text += String.fromCharCode(parseInt(digits, 16));
      } else {
        text += simple[escape] ?? escape;
      }
    }
  }

  private regex(): BSONRegExp {
    const literal = this.match(/\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+\/[a-z]*/) ?? this.fail('a regular expression');
    const end = literal.lastIndexOf('/');
    // Matching happens on the MongoDB server, never here.
    return new BSONRegExp(literal.slice(1, end), literal.slice(end + 1).replace(/[^imsux]/g, ''));
  }
}

export const parseMongoScript = (source: string): MongoStatement[] => new Parser(source).parseScript();
export const parseMongoValue = (source: string): unknown => new Parser(source).parseSingleValue();
