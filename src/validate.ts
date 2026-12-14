/**
 * Small checks for config files (mock profiles, load scenarios). A typo in a
 * benchmark config silently changes what is measured, so unknown fields and
 * out-of-range values are errors that name the field.
 */

export function asObject(raw: unknown, what: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError(`${what} must be an object`);
  }
  return raw as Record<string, unknown>;
}

export function rejectUnknownKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw new TypeError(`unknown ${what} field "${key}"`);
  }
}

export function requireThat(condition: boolean, field: string, rule: string): asserts condition {
  if (!condition) throw new RangeError(`${field} ${rule}`);
}

export const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
export const isInteger = (value: unknown): value is number => Number.isInteger(value);
