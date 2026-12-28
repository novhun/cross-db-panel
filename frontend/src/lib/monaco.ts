import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/features/register.all';
import 'monaco-editor/languages/definitions/javascript/register';
import 'monaco-editor/languages/definitions/mysql/register';
import 'monaco-editor/languages/definitions/pgsql/register';
import 'monaco-editor/languages/definitions/redis/register';
import 'monaco-editor/languages/definitions/sql/register';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import { language as mysql } from 'monaco-editor/languages/definitions/mysql/mysql';
import { language as pgsql } from 'monaco-editor/languages/definitions/pgsql/pgsql';
import { language as redis } from 'monaco-editor/languages/definitions/redis/redis';
import { language as sql } from 'monaco-editor/languages/definitions/sql/sql';
import type { TableColumns } from './types';

self.MonacoEnvironment = { getWorker: () => new EditorWorker() };
// Use the bundled editor. The default loads it from a CDN.
loader.config({ monaco });

const theme = (base: 'vs' | 'vs-dark', colors: Record<string, string>): monaco.editor.IStandaloneThemeData => ({
  base,
  inherit: true,
  rules: [],
  colors,
});
monaco.editor.defineTheme('crossdb-dark', theme('vs-dark', {
  'editor.background': '#15181d',
  'editor.lineHighlightBackground': '#1c2027',
  'editorLineNumber.foreground': '#4d5665',
  'editorWidget.background': '#1a1e24',
  'editorSuggestWidget.background': '#1a1e24',
  'editorSuggestWidget.border': '#2d333d',
}));
monaco.editor.defineTheme('crossdb-light', theme('vs', { 'editor.lineHighlightBackground': '#f4f5f7' }));

/** What autocomplete knows about the database behind each open editor. */
const schemas = new Map<string, () => TableColumns[]>();

export function registerSchema(modelUri: string, getSchema: () => TableColumns[]): () => void {
  schemas.set(modelUri, getSchema);
  return () => schemas.delete(modelUri);
}

const { CompletionItemKind } = monaco.languages;

function wordRange(model: monaco.editor.ITextModel, position: monaco.Position): monaco.IRange {
  const word = model.getWordUntilPosition(position);
  return {
    startLineNumber: position.lineNumber,
    endLineNumber: position.lineNumber,
    startColumn: word.startColumn,
    endColumn: word.endColumn,
  };
}

/** Quotes a name only when the engine needs it. */
function quoteIfNeeded(name: string, language: string): string {
  if (language === 'pgsql' ? /^[a-z_][a-z0-9_]*$/.test(name) : /^[A-Za-z_]\w*$/.test(name)) return name;
  return language === 'mysql' ? `\`${name.replace(/`/g, '``')}\`` : `"${name.replace(/"/g, '""')}"`;
}

function registerSqlCompletion(languageId: string, keywords: string[], functions: string[]): void {
  monaco.languages.registerCompletionItemProvider(languageId, {
    triggerCharacters: ['.'],
    provideCompletionItems(model, position) {
      const range = wordRange(model, position);
      const schema = schemas.get(model.uri.toString())?.() ?? [];
      const text = model.getValue();
      const before = model.getLineContent(position.lineNumber).slice(0, range.startColumn - 1);
      const column = (name: string, table: string, rank: string): monaco.languages.CompletionItem => ({
        label: { label: name, description: table },
        kind: CompletionItemKind.Field,
        insertText: quoteIfNeeded(name, languageId),
        sortText: rank + name,
        range,
      });
      const table = (entry: TableColumns): monaco.languages.CompletionItem => ({
        label: { label: entry.table, description: entry.schema ?? 'table' },
        kind: CompletionItemKind.Struct,
        insertText: quoteIfNeeded(entry.table, languageId),
        sortText: `2${entry.table}`,
        range,
      });

      const owner = /["`]?([\w$]+)["`]?\.$/.exec(before)?.[1]?.toLowerCase();
      if (owner) {
        // The name before the dot is a table, an alias of one, or a schema.
        const alias = new RegExp(`(?:from|join|update|into)\\s+(?:["\`]?[\\w$]+["\`]?\\.)?["\`]?([\\w$]+)["\`]?\\s+(?:as\\s+)?${owner.replace(/\$/g, '\\$')}\\b`, 'i').exec(text)?.[1]?.toLowerCase();
        const tables = schema.filter((entry) => [owner, alias].includes(entry.table.toLowerCase()));
        const inSchema = schema.filter((entry) => entry.schema?.toLowerCase() === owner);
        return { suggestions: [...tables.flatMap((entry) => entry.columns.map((name) => column(name, entry.table, '1'))), ...inSchema.map(table)] };
      }

      const mentioned = new Set((text.match(/[\w$]+/g) ?? []).map((word) => word.toLowerCase()));
      const used = schema.filter((entry) => mentioned.has(entry.table.toLowerCase()));
      return {
        suggestions: [
          ...used.flatMap((entry) => entry.columns.map((name) => column(name, entry.table, '1'))),
          ...schema.map(table),
          ...keywords.map((word) => ({ label: word, kind: CompletionItemKind.Keyword, insertText: word, sortText: `3${word}`, range })),
          ...functions.map((word) => ({ label: word, kind: CompletionItemKind.Function, insertText: word, sortText: `4${word}`, range })),
        ],
      };
    },
  });
}

for (const [id, language] of [['sql', sql], ['pgsql', pgsql], ['mysql', mysql]] as const) {
  registerSqlCompletion(id, language.keywords ?? [], language.builtinFunctions ?? []);
}

const MONGO_METHODS = [
  'find', 'findOne', 'aggregate', 'countDocuments', 'distinct', 'insertOne', 'insertMany', 'updateOne', 'updateMany',
  'replaceOne', 'deleteOne', 'deleteMany', 'createIndex', 'dropIndex', 'getIndexes', 'drop',
];
const MONGO_CURSOR_METHODS = ['sort', 'limit', 'skip', 'project', 'count', 'explain'];

monaco.languages.registerCompletionItemProvider('javascript', {
  triggerCharacters: ['.', '$'],
  provideCompletionItems(model, position) {
    const range = wordRange(model, position);
    const schema = schemas.get(model.uri.toString())?.();
    if (!schema) return { suggestions: [] };
    const before = model.getValueInRange({ ...range, startLineNumber: 1, startColumn: 1, endColumn: range.startColumn });
    const items = (names: string[], kind: monaco.languages.CompletionItemKind, description: string) =>
      names.map((name) => ({ label: { label: name, description }, kind, insertText: name, range }));
    const method = CompletionItemKind.Method;
    if (/\bdb\.$/.test(before)) {
      return {
        suggestions: [
          ...items(schema.map((entry) => entry.table), CompletionItemKind.Struct, 'collection'),
          ...items(['runCommand', 'getCollectionNames', 'getCollection', 'createCollection', 'stats'], method, 'database'),
        ],
      };
    }
    if (/\bdb\.[\w$]+\.$/.test(before)) return { suggestions: items(MONGO_METHODS, method, 'collection method') };
    if (/\)\s*\.$/.test(before)) return { suggestions: items(MONGO_CURSOR_METHODS, method, 'cursor method') };
    const current = [...before.matchAll(/\bdb\.([\w$]+)\./g)].at(-1)?.[1];
    const fields = schema.find((entry) => entry.table === current)?.columns ?? [];
    return { suggestions: items(before.trim() ? fields : ['db'], CompletionItemKind.Field, 'field') };
  },
});

monaco.languages.registerCompletionItemProvider('redis', {
  provideCompletionItems(model, position) {
    const range = wordRange(model, position);
    const atStart = model.getLineContent(position.lineNumber).slice(0, range.startColumn - 1).trim() === '';
    const names = atStart ? (redis.keywords ?? []) : [];
    return { suggestions: names.map((name) => ({ label: name, kind: CompletionItemKind.Keyword, insertText: name, range })) };
  },
});

export { monaco };
