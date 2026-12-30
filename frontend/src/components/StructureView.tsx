import { KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import type { ColumnInfo, Connection, DbObject, ObjectRef, ObjectStructure } from '../lib/types';
import { databaseKey, errorMessage, useApp } from '../store/app.store';
import { ColumnDialog } from './SchemaDialogs';
import { Button, ErrorText, IconButton, Spinner } from './ui';

function Section({ title, action, headers, rows }: { title: string; action?: ReactNode; headers: string[]; rows: ReactNode[][] }) {
  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-semibold">{title}</h3>
        {action}
      </div>
      <div className="overflow-x-auto rounded border border-line">
        <table className="w-full border-collapse text-left">
          <thead className="bg-panel text-soft">
            <tr>{headers.map((header, i) => <th key={i} className="px-3 py-1.5 font-medium whitespace-nowrap">{header}</th>)}</tr>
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

export function StructureView({
  connection,
  objectRef,
  objectKind,
  version,
  onChanged,
}: {
  connection: Connection;
  objectRef: ObjectRef;
  objectKind: DbObject['kind'];
  version: number;
  onChanged(): void;
}) {
  const [structure, setStructure] = useState<ObjectStructure | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [columnModal, setColumnModal] = useState<{ open: true; existing: ColumnInfo | null } | null>(null);
  const { confirm, toast, withLoading } = useApp.getState();

  useEffect(() => {
    let current = true;
    setError(null);
    api.structure(connection.id, objectRef).then(
      (value) => current && setStructure(value),
      (reason) => current && setError(errorMessage(reason)),
    );
    return () => {
      current = false;
    };
  }, [connection.id, objectRef, version]);

  if (error) return <div className="p-4"><ErrorText>{error}</ErrorText></div>;
  if (!structure) return <div className="p-4"><Spinner label="Reading structure…" /></div>;

  const { columns, indexes, foreignKeys, ddl, properties } = structure;
  const canEditColumns = !connection.readOnly && objectKind !== 'view' && connection.type !== 'redis';
  const fieldLabel = connection.type === 'mongodb' ? 'field' : 'column';

  const notifyChanged = () => {
    const dbKey = databaseKey(connection.id, objectRef.database);
    useApp.setState((state) => ({
      columns: Object.fromEntries(Object.entries(state.columns).filter(([k]) => k !== dbKey)),
    }));
    onChanged();
  };

  const dropColumn = async (column: ColumnInfo) => {
    const ok = await confirm({
      title: `Drop ${fieldLabel} “${column.name}”?`,
      message: `This permanently removes ${fieldLabel} “${column.name}” from ${objectRef.name}. This cannot be undone.`,
      confirmLabel: `Yes, drop ${fieldLabel}`,
      cancelLabel: 'No',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await withLoading(`Dropping ${fieldLabel} ${column.name}…`, () =>
        api.alterColumn(connection.id, objectRef, { kind: 'drop', name: column.name }),
      );
      toast(`Dropped ${fieldLabel} “${column.name}”`);
      notifyChanged();
    } catch (reason) {
      toast(errorMessage(reason), 'error');
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4 select-text">
      {properties.length > 0 && (
        <dl className="flex flex-wrap gap-x-8 gap-y-2">
          {properties.map(({ label, value }) => <div key={label}><dt className="text-faint">{label}</dt><dd>{value}</dd></div>)}
        </dl>
      )}
      <Section
        title={connection.type === 'mongodb' ? 'Fields' : 'Columns'}
        action={
          canEditColumns && (
            <Button icon={Plus} onClick={() => setColumnModal({ open: true, existing: null })}>
              Add {fieldLabel}
            </Button>
          )
        }
        headers={canEditColumns ? ['Name', 'Type', 'Nullable', 'Default', ''] : ['Name', 'Type', 'Nullable', 'Default']}
        rows={columns.map((column) => {
          const locked = connection.type === 'mongodb' && column.name === '_id';
          const baseRow: ReactNode[] = [
            <span className="inline-flex items-center gap-1.5">{column.name}{column.primaryKey && <KeyRound size={11} className="text-warn" aria-label="Primary key" />}</span>,
            <span className="text-value">{column.type}</span>,
            column.nullable ? 'yes' : 'no',
            <span className="text-soft">{column.defaultValue ?? ''}{column.generated && column.defaultValue ? ' (generated)' : ''}</span>,
          ];
          if (canEditColumns) {
            baseRow.push(
              locked ? null : (
                <span className="inline-flex items-center justify-end gap-0.5">
                  <IconButton
                    icon={Pencil}
                    label={`Edit ${column.name}`}
                    onClick={() => setColumnModal({ open: true, existing: column })}
                  />
                  <IconButton
                    icon={Trash2}
                    label={`Drop ${column.name}`}
                    onClick={() => void dropColumn(column)}
                  />
                </span>
              ),
            );
          }
          return baseRow;
        })}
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
      {columnModal && (
        <ColumnDialog
          connection={connection}
          objectRef={objectRef}
          existing={columnModal.existing}
          onSaved={notifyChanged}
          onClose={() => setColumnModal(null)}
        />
      )}
    </div>
  );
}
