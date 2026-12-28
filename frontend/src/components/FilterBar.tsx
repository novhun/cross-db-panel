import { Plus, X } from 'lucide-react';
import type { ColumnInfo, Filter, FilterOperator } from '../lib/types';
import { Button, IconButton, Input, Select } from './ui';

const OPERATORS: Record<FilterOperator, string> = {
  eq: '=',
  ne: '≠',
  lt: '<',
  lte: '≤',
  gt: '>',
  gte: '≥',
  contains: 'contains',
  starts_with: 'starts with',
  is_null: 'is NULL',
  not_null: 'is not NULL',
};

interface FilterBarProps {
  columns: ColumnInfo[];
  filters: Filter[];
  onChange(filters: Filter[]): void;
  onApply(): void;
  onClear(): void;
}

export function FilterBar({ columns, filters, onChange, onApply, onClear }: FilterBarProps) {
  const update = (index: number, values: Partial<Filter>) =>
    onChange(filters.map((filter, i) => (i === index ? { ...filter, ...values } : filter)));
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onApply();
      }}
      className="flex flex-col gap-1.5 border-b border-line bg-panel px-3 py-2"
    >
      {filters.map((filter, index) => (
        <div key={index} className="flex items-center gap-1.5">
          <Select aria-label="Column" value={filter.column} onChange={(event) => update(index, { column: event.target.value })} className="w-44">
            {columns.map((column) => <option key={column.name}>{column.name}</option>)}
            {!columns.some((column) => column.name === filter.column) && <option>{filter.column}</option>}
          </Select>
          <Select aria-label="Condition" value={filter.operator} onChange={(event) => update(index, { operator: event.target.value as FilterOperator })} className="w-28">
            {Object.entries(OPERATORS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
          <Input
            autoFocus={index === filters.length - 1}
            aria-label="Value"
            value={filter.value}
            disabled={filter.operator === 'is_null' || filter.operator === 'not_null'}
            onChange={(event) => update(index, { value: event.target.value })}
            className="w-64 font-mono text-[12px]"
          />
          <IconButton icon={X} label="Remove condition" onClick={() => (filters.length === 1 ? onClear() : onChange(filters.filter((_, i) => i !== index)))} />
        </div>
      ))}
      <div className="flex gap-1.5">
        <Button type="submit" variant="primary">Apply</Button>
        <Button icon={Plus} onClick={() => onChange([...filters, { column: columns[0]?.name ?? '', operator: 'eq', value: '' }])}>Add condition</Button>
        <Button variant="ghost" onClick={onClear}>Clear</Button>
      </div>
    </form>
  );
}
