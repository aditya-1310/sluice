/**
 * The mock's definition of a token: one whitespace-separated word.
 *
 * Real providers use subword tokenizers. The mock does not need to match
 * them; it needs a rule simple enough that a test can predict the exact
 * count, because the gateway's bill is later checked against the mock's.
 */
export function countTokens(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}
