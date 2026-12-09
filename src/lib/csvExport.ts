export function toCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  const firstNonSpace = raw.trimStart().charAt(0);
  const safe = typeof value === 'string' && firstNonSpace !== '' && '=+-@'.includes(firstNonSpace)
    ? "'" + raw
    : raw;
  return '"' + safe.replace(/"/g, '""') + '"';
}

export function toCsv(rows: readonly (readonly unknown[])[]): string {
  return '\uFEFF' + rows.map(row => row.map(toCsvCell).join(',')).join('\r\n');
}
