import { KeyRound } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import type { ObjectRef, ObjectStructure } from '../lib/types';
import { errorMessage } from '../store/app.store';
import { ErrorText, Spinner } from './ui';

function Section({ title, headers, rows }: { title: string; headers: string[]; rows: ReactNode[][] }) {
  return (
    <section>
      <h3 className="mb-2 font-semibold">{title}</h3>
      <div className="overflow-x-auto rounded border border-line">
        <table className="w-full border-collapse text-left">
          <thead className="bg-panel text-soft">
            <tr>{headers.map((header) => <th key={header} className="px-3 py-1.5 font-medium whitespace-nowrap">{header}</th>)}</tr>
          </thead>
          <tbody className="font-mono text-[12px]">
            {rows.map((row, i) => (
              <tr key={i} className="border-t border-line">
                {row.map((cell, j) => <td key={j} className="px-3 py-1.5 align-top">{cell}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function StructureView({ connectionId, objectRef, version }: { connectionId: string; objectRef: ObjectRef; version: number }) {
  const [structure, setStructure] = useState<ObjectStructure | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    setError(null);
    api.structure(connectionId, objectRef).then(
      (value) => current && setStructure(value),
      (reason) => current && setError(errorMessage(reason)),
    );
    return () => {
      current = false;
    };
  }, [connectionId, objectRef, version]);

  if (error) return <div className="p-4"><ErrorText>{error}</ErrorText></div>;
  if (!structure) return <div className="p-4"><Spinner label="Reading structure…" /></div>;
  const { columns, indexes, foreignKeys, ddl, properties } = structure;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4 select-text">
      {properties.length > 0 && (
        <dl className="flex flex-wrap gap-x-8 gap-y-2">
          {properties.map(({ label, value }) => <div key={label}><dt className="text-faint">{label}</dt><dd>{value}</dd></div>)}
        </dl>
      )}
      <Section
        title="Columns"
        headers={['Name', 'Type', 'Nullable', 'Default']}
        rows={columns.map((column) => [
          <span className="inline-flex items-center gap-1.5">{column.name}{column.primaryKey && <KeyRound size={11} className="text-warn" aria-label="Primary key" />}</span>,
          <span className="text-value">{column.type}</span>,
          column.nullable ? 'yes' : 'no',
          <span className="text-soft">{column.defaultValue ?? ''}{column.generated && column.defaultValue ? ' (generated)' : ''}</span>,
        ])}
      />
      {indexes.length > 0 && (
        <Section title="Indexes" headers={['Name', 'Columns', 'Unique']} rows={indexes.map((index) => [index.name, index.columns.join(', '), index.unique ? 'yes' : 'no'])} />
      )}
      {foreignKeys.length > 0 && (
        <Section
          title="Foreign keys"
          headers={['Name', 'Columns', 'References']}
          rows={foreignKeys.map((key) => [key.name, key.columns.join(', '), `${key.referencedTable} (${key.referencedColumns.join(', ')})`])}
        />
      )}
      {ddl && (
        <section>
          <h3 className="mb-2 font-semibold">Definition</h3>
          <pre className="overflow-x-auto rounded border border-line bg-panel p-3 font-mono text-[12px]">{ddl}</pre>
        </section>
      )}
    </div>
  );
}
