import { useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../lib/api';
import { DB_TYPES, ENGINES } from '../lib/engines';
import type { Connection, ConnectionInput, DbType } from '../lib/types';
import { errorMessage, useApp } from '../store/app.store';
import { Button, EngineBadge, ErrorText, Input, LoadingBar, Modal } from './ui';

const emptyForm = (type: DbType): ConnectionInput => ({
  name: '',
  type,
  host: type === 'sqlite' ? '' : 'localhost',
  port: ENGINES[type].port,
  username: '',
  database: '',
  filePath: '',
  authSource: '',
  ssl: false,
  sslVerify: true,
  readOnly: false,
});

function detectTypeFromUri(value: string): DbType | null {
  const trimmed = value.trim();
  if (/^postgres(?:ql)?:\/\//i.test(trimmed)) return 'postgres';
  if (/^(?:mysql2?|mariadb):\/\//i.test(trimmed)) return 'mysql';
  if (/^mongodb(?:\+srv)?:\/\//i.test(trimmed)) return 'mongodb';
  if (/^rediss?:\/\//i.test(trimmed)) return 'redis';
  if (/^(?:sqlite|file):\/\//i.test(trimmed)) return 'sqlite';
  return null;
}

function uriFallbackName(value?: string): string {
  if (!value) return '';
  try {
    const parsed = new URL(value.trim());
    if (parsed.hostname) return parsed.hostname;
    const base = parsed.pathname.split('/').filter(Boolean).at(-1);
    return base ?? '';
  } catch {
    return '';
  }
}

function formFrom(connection: Connection): ConnectionInput {
  const { id: _id, hasPassword: _password, hasUri: _uri, ...form } = connection;
  return form;
}

function Field({ label, hint, className = '', children }: { label: string; hint?: string; className?: string; children: ReactNode }) {
  return (
    <label className={`flex flex-col gap-1 ${className}`}>
      <span className="text-soft">{label}</span>
      {children}
      {hint && <span className="text-[12px] text-faint">{hint}</span>}
    </label>
  );
}

function Check({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange(checked: boolean): void; disabled?: boolean }) {
  return (
    <label className={`flex items-center gap-2 ${disabled ? 'opacity-50' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} className="accent-accent" />
      {label}
    </label>
  );
}

export function ConnectionDialog({ connection }: { connection: Connection | null }) {
  const { set, loadConnections, forget, connect, toggle, toast } = useApp.getState();
  const disabledEngines = useApp((state) => state.auth?.disabledEngines ?? []);
  const allowedTypes = DB_TYPES.filter((type) => !disabledEngines.includes(type));
  const [form, setForm] = useState<ConnectionInput>(() => (connection ? formFrom(connection) : emptyForm(allowedTypes[0] ?? 'postgres')));
  const [useUri, setUseUri] = useState(connection?.hasUri ?? false);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [outcome, setOutcome] = useState<{ ok: boolean; message: string } | null>(null);

  const change = (values: Partial<ConnectionInput>) => {
    setForm((current) => ({ ...current, ...values }));
    setOutcome(null);
  };
  const text = (field: 'name' | 'host' | 'username' | 'database' | 'filePath' | 'authSource' | 'password' | 'uri') => ({
    value: form[field] ?? '',
    onChange: (event: { target: { value: string } }) => change({ [field]: event.target.value }),
  });

  const close = () => set({ editing: null });

  /** Leaving `password` or `uri` out tells the server to keep the saved one. */
  const input = (): ConnectionInput => {
    const values: ConnectionInput = {
      ...form,
      name: form.name.trim() || form.database || form.host || uriFallbackName(form.uri) || ENGINES[form.type].label,
    };
    if (useUri) {
      values.host = '';
      values.port = 0;
      values.username = '';
      values.password = '';
      values.filePath = '';
      values.authSource = '';
      values.ssl = false;
      values.sslVerify = true;
    } else {
      values.uri = '';
    }
    return values;
  };

  const test = async () => {
    setBusy('test');
    setOutcome(null);
    try {
      const { version } = await api.testConnection(connection?.id ?? null, input());
      setOutcome({ ok: true, message: `Connected to ${version}` });
    } catch (error) {
      setOutcome({ ok: false, message: errorMessage(error) });
    }
    setBusy(null);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy('save');
    try {
      const saved = connection ? await api.updateConnection(connection.id, input()) : await api.createConnection(input());
      forget(saved.id);
      await loadConnections();
      close();
      toggle(saved.id, true);
      if (!(await connect(saved.id))) toast(`Saved “${saved.name}”, but it could not connect.`, 'error');
    } catch (error) {
      setOutcome({ ok: false, message: errorMessage(error) });
      setBusy(null);
    }
  };

  const isFile = form.type === 'sqlite';
  const isUri = useUri;
  const savedHint = 'Saved. Leave empty to keep it.';

  return (
    <Modal title={connection ? `Edit ${connection.name}` : 'New connection'} onClose={close} width={560}>
      <form onSubmit={save}>
        <div className="flex flex-col gap-4 p-4">
          {!connection && (
            <div role="radiogroup" aria-label="Database type" className="grid grid-cols-5 gap-2">
              {allowedTypes.map((type) => (
                <button
                  key={type}
                  type="button"
                  role="radio"
                  aria-checked={form.type === type}
                  onClick={() => {
                    setForm({ ...emptyForm(type), name: form.name, ...(useUri && form.uri ? { uri: form.uri } : {}) });
                    setOutcome(null);
                  }}
                  className={`flex flex-col items-center gap-2 rounded border px-1 py-3 text-[12px] ${form.type === type ? 'border-accent bg-raised' : 'border-line hover:bg-hover'}`}
                >
                  <EngineBadge type={type} size={24} />
                  {type === 'mysql' ? 'MySQL' : ENGINES[type].label}
                </button>
              ))}
            </div>
          )}

          <Field label="Name">
            <Input {...text('name')} maxLength={100} placeholder="Shown in the sidebar" autoFocus />
          </Field>

          <Check
            label="Use a connection string"
            checked={useUri}
            onChange={(checked) => {
              setUseUri(checked);
              setOutcome(null);
              if (!checked && !isFile) {
                change({ host: form.host || 'localhost', port: form.port || ENGINES[form.type].port });
              }
            }}
          />

          {isUri && (
            <Field
              label="Connection string"
              hint={connection?.hasUri ? savedHint : 'Stored encrypted, because it can hold a password. Include TLS parameters in the URI if needed.'}
            >
              <Input
                value={form.uri ?? ''}
                onChange={(event) => {
                  const next = event.target.value;
                  const detected = !connection ? detectTypeFromUri(next) : null;
                  if (detected && detected !== form.type) {
                    setForm({ ...emptyForm(detected), name: form.name, uri: next || undefined });
                    setOutcome(null);
                  } else {
                    change({ uri: next || undefined });
                  }
                }}
                required={!connection?.hasUri}
                placeholder={ENGINES[form.type].uriPlaceholder}
                className="font-mono"
              />
            </Field>
          )}

          {isFile && !isUri && (
            <Field label="Database file" hint="Full path on the computer that runs the CrossData server.">
              <Input {...text('filePath')} required placeholder="/Users/me/data/app.sqlite" className="font-mono" />
            </Field>
          )}

          {!isFile && !isUri && (
            <>
              <div className="grid grid-cols-[1fr_110px] gap-3">
                <Field label="Host">
                  <Input {...text('host')} required />
                </Field>
                <Field label="Port">
                  <Input type="number" min={1} max={65535} required value={form.port || ''} onChange={(event) => change({ port: Number(event.target.value) })} />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="User">
                  <Input {...text('username')} placeholder={form.type === 'redis' ? 'Optional' : ''} />
                </Field>
                <Field label="Password" hint={connection?.hasPassword ? savedHint : undefined}>
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={form.password ?? ''}
                    onChange={(event) => change({ password: event.target.value || undefined })}
                  />
                </Field>
              </div>
              {connection?.hasPassword && (
                <Check label="Remove the saved password" checked={form.password === ''} onChange={(checked) => change({ password: checked ? '' : undefined })} />
              )}
            </>
          )}

          {!isFile && (
            <div className="grid grid-cols-2 gap-3">
              <Field label={form.type === 'redis' ? 'Database number' : 'Default database'}>
                <Input
                  {...text('database')}
                  placeholder={isUri ? 'From connection string' : form.type === 'postgres' ? 'postgres' : form.type === 'redis' ? '0' : 'Optional'}
                />
              </Field>
              {form.type === 'mongodb' && !isUri && (
                <Field label="Authentication database">
                  <Input {...text('authSource')} placeholder="admin" />
                </Field>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-x-6 gap-y-2">
            {!isFile && !isUri && (
              <>
                <Check label="Use TLS" checked={form.ssl} onChange={(ssl) => change({ ssl })} />
                <Check label="Verify the certificate" checked={form.sslVerify} disabled={!form.ssl} onChange={(sslVerify) => change({ sslVerify })} />
              </>
            )}
            <Check label="Read-only" checked={form.readOnly} onChange={(readOnly) => change({ readOnly })} />
          </div>

          {busy && <LoadingBar label={busy === 'test' ? 'Testing connection…' : 'Saving and connecting…'} />}
          {outcome && (outcome.ok ? <p role="status" className="text-good">{outcome.message}</p> : <ErrorText>{outcome.message}</ErrorText>)}
        </div>
        <div className="flex gap-2 border-t border-line px-4 py-3">
          <Button onClick={test} busy={busy === 'test'} disabled={busy !== null}>
            Test connection
          </Button>
          <span className="flex-1" />
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy === 'save'} disabled={busy !== null}>
            Save and connect
          </Button>
        </div>
      </form>
    </Modal>
  );
}
