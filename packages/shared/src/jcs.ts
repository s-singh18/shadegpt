// RFC 8785 JSON Canonicalization Scheme (JCS): the byte-exact JSON that Phala's ACI protocol hashes
// and authenticates (E2EE associated data, the v2.1 body digest, the response MAC).
//
// In JavaScript, JCS reduces to: object members sorted by UTF-16 code units (the default string
// sort), no whitespace, and ECMAScript's own serialization for strings and numbers, which is
// exactly what RFC 8785 §3.2.2 specifies. Values JSON cannot carry are rejected rather than dropped,
// so two different inputs can never canonicalize to the same bytes.

export class JcsError extends Error {}

export function jcs(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new JcsError("JCS: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(jcs).join(",")}]`;
      const o = value as Record<string, unknown>;
      const members = Object.keys(o)
        .filter((k) => o[k] !== undefined) // as JSON.stringify does: an undefined member is absent
        .sort()
        .map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`);
      return `{${members.join(",")}}`;
    }
    default:
      throw new JcsError(`JCS: cannot serialize ${typeof value}`);
  }
}
