/** Check whether a complaint field has a meaningful value, without dropping `false`. */
export function hasFieldValue(value: unknown): value is string | boolean {
  if (typeof value === 'boolean') return true;
  if (value === undefined || value === null) return false;
  return String(value).trim() !== '';
}

/** Format a complaint field value for display (booleans become Yes/No). */
export function formatFieldValue(value: string | boolean): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}
