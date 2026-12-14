import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { KeyConfig } from "./config.ts";

const KEY_PREFIX = "sk-sluice-";

/** SHA-256 of a key, as lowercase hex. This is the only form of a key that is ever stored. */
export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Makes a new client key. The key itself is shown once to whoever runs this; the config gets the hash. */
export function generateKey(): { key: string; sha256: string } {
  const key = KEY_PREFIX + randomBytes(32).toString("base64url");
  return { key, sha256: hashKey(key) };
}

/**
 * A key arrives the way the client's SDK already sends one:
 * `Authorization: Bearer <key>` (OpenAI style) or `x-api-key: <key>` (Anthropic style).
 */
function presentedKey(headers: IncomingHttpHeaders): string | undefined {
  const apiKey = headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey !== "") return apiKey;
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? "");
  return bearer?.[1];
}

/** The set of client keys this gateway accepts, held only as hashes. */
export class KeyStore {
  readonly #idByHash = new Map<string, { id: string; digest: Buffer }>();

  constructor(keys: readonly Pick<KeyConfig, "id" | "sha256">[]) {
    for (const { id, sha256 } of keys) this.#idByHash.set(sha256, { id, digest: Buffer.from(sha256, "hex") });
  }

  /** Returns the id of the key the request carries, or undefined when it carries none that is known. */
  authenticate(headers: IncomingHttpHeaders): string | undefined {
    const key = presentedKey(headers);
    if (key === undefined) return undefined;
    const digest = createHash("sha256").update(key).digest();
    const match = this.#idByHash.get(digest.toString("hex"));
    // The lookup compares hashes, so its timing says nothing about a real key.
    // The constant-time comparison is a second guard that costs nothing.
    return match !== undefined && timingSafeEqual(match.digest, digest) ? match.id : undefined;
  }
}
