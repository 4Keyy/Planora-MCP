export const maxMessageBytes = 1_000_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });

// Bound work before passing untrusted JSON to recursive schema or protocol handlers.
export function decodeObject(bytes: Uint8Array, allowArray = false): object {
  const value: unknown = JSON.parse(utf8.decode(bytes));
  if (!value || typeof value !== "object" || (!allowArray && Array.isArray(value)))
    throw new TypeError("Expected a JSON object");
  let remaining = 100_000;
  function check(item: unknown, depth: number) {
    if (--remaining < 0 || depth > 32) throw new RangeError("JSON too complex");
    if (item && typeof item === "object") {
      for (const key of Object.keys(item)) {
        if (key === "__proto__" || key === "prototype" || key === "constructor")
          throw new TypeError("Reserved object property");
        check((item as Record<string, unknown>)[key], depth + 1);
      }
    }
  }
  check(value, 0);
  return value;
}
