import { createHash } from 'node:crypto';

type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
function sorted(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted(value[key]!)]),
    );
  }
  return value;
}
/** v1: recursively sorted keys, preserved array order, JSON UTF-8, SHA-256 hex. */
export function hashCanonicalPayload(value: JsonValue): string {
  return createHash('sha256')
    .update(JSON.stringify(sorted(value)))
    .digest('hex');
}
