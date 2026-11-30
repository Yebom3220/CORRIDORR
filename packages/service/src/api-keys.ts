// API keys with a stable identity behind them (#266).
//
// A run is owned by a tenant, never by the secret that created it: the owner
// stored on the run is `tenant:<name>` for a named key and an scrypt digest of
// the key for the deprecated bare-key `Set`. So a database dump holds no
// credential, and rotating a tenant's key keeps its runs readable.

import { scryptSync } from "node:crypto";
import { constantTimeEqual } from "@corridor/types";

export interface ApiKey {
  /** The bearer token the client presents. */
  readonly secret: string;
  /** Who owns the runs this key creates. Keys sharing a tenant see the same runs. */
  readonly tenant: string;
  /** Last instant the key is accepted, in epoch milliseconds. Unset never expires. */
  readonly notAfter?: number;
}

/**
 * Named keys, by key id. The id is what appears in logs. A bare `Set` of secrets
 * is the deprecated form: no id, no expiry, and each key is its own tenant, so
 * it cannot be rotated without losing sight of earlier runs.
 */
export type ApiKeys = ReadonlySet<string> | ReadonlyMap<string, ApiKey>;

/** What a presented token resolved to. */
export type ApiKeyMatch =
  | {
      readonly ok: true;
      readonly keyId?: string;
      readonly tenant?: string;
      /** The owner to record on new runs. */
      readonly owner: string;
      /** Other stored owner values that mean the same tenant. */
      readonly ownerAliases: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: "unknown" | "expired";
      readonly keyId?: string;
    };

/** One owner rewrite: every run owned by a value in `from` belongs to `to`. */
export interface OwnerRewrite {
  readonly from: readonly string[];
  readonly to: string;
}

const NAME_RE = /^[A-Za-z0-9._-]+$/;

// Fixed, because the digest must be the same on every instance and restart.
const DIGEST_SALT = "corridor-in-a-box/api-key-owner/v1";
const digests = new Map<string, string>();

/**
 * The stand-in for a key wherever one would otherwise be stored. scrypt, not a
 * bare hash: an operator may have chosen a guessable key. It is slow on purpose,
 * so results are cached, and it must only ever be called with a **configured**
 * key: calling it with whatever a client presents would let anyone fill the
 * cache and burn CPU.
 */
export function keyDigest(secret: string): string {
  let digest = digests.get(secret);
  if (digest === undefined) {
    digest = `key-scrypt:${scryptSync(secret, DIGEST_SALT, 32).toString("hex")}`;
    digests.set(secret, digest);
  }
  return digest;
}

function tenantOwner(tenant: string): string {
  return `tenant:${tenant}`;
}

/** Every value an earlier version could have stored for any of this tenant's keys. */
function aliasesFor(keys: ReadonlyMap<string, ApiKey>, tenant: string): string[] {
  const out: string[] = [];
  for (const key of keys.values()) {
    if (key.tenant === tenant) out.push(key.secret, keyDigest(key.secret));
  }
  return out;
}

/**
 * Resolve a bearer token. Every configured key is compared in constant time:
 * `Set.has()` and an early return both leak timing about the presented value,
 * and the number of keys is operator-sized.
 */
export function matchApiKey(
  keys: ApiKeys,
  presented: string | undefined,
  nowMs: number,
): ApiKeyMatch {
  if (!presented) return { ok: false, reason: "unknown" };

  if (keys instanceof Set) {
    let matched = false;
    for (const key of keys as ReadonlySet<string>) {
      if (constantTimeEqual(key, presented)) matched = true;
    }
    return matched
      ? { ok: true, owner: keyDigest(presented), ownerAliases: [presented] }
      : { ok: false, reason: "unknown" };
  }

  const named = keys as ReadonlyMap<string, ApiKey>;
  let found: { keyId: string; key: ApiKey } | undefined;
  for (const [keyId, key] of named) {
    if (constantTimeEqual(key.secret, presented)) found = { keyId, key };
  }
  if (!found) return { ok: false, reason: "unknown" };
  const { keyId, key } = found;
  if (key.notAfter !== undefined && nowMs > key.notAfter) {
    return { ok: false, reason: "expired", keyId };
  }
  return {
    ok: true,
    keyId,
    tenant: key.tenant,
    owner: tenantOwner(key.tenant),
    ownerAliases: aliasesFor(named, key.tenant),
  };
}

/** Whether a run's stored owner is the caller. A run with no owner is nobody's. */
export function isOwnedBy(
  owner: string | undefined,
  match: Extract<ApiKeyMatch, { ok: true }>,
): boolean {
  if (owner === undefined) return false;
  let owned = false;
  for (const candidate of [match.owner, ...match.ownerAliases]) {
    if (constantTimeEqual(owner, candidate)) owned = true;
  }
  return owned;
}

/** Two tenants must not share a secret: the caller's identity would be a guess. */
export function assertApiKeys(keys: ApiKeys): void {
  if (keys instanceof Set) return;
  const seen = new Map<string, string>();
  for (const [keyId, key] of keys as ReadonlyMap<string, ApiKey>) {
    if (!key.secret) throw new Error(`api key "${keyId}" has an empty secret`);
    if (!key.tenant) throw new Error(`api key "${keyId}" has an empty tenant`);
    if (key.notAfter !== undefined && !Number.isFinite(key.notAfter)) {
      throw new Error(`api key "${keyId}" has a notAfter that is not a number`);
    }
    const other = seen.get(key.secret);
    if (other !== undefined) {
      throw new Error(`api keys "${other}" and "${keyId}" have the same secret`);
    }
    seen.set(key.secret, keyId);
  }
}

/**
 * The rewrites that move runs recorded under a secret (or its digest) to the
 * owner recorded today. Apply them with `IdempotencyStore.reassignOwner` while
 * the old key is still configured: once it is removed, nothing can say whose
 * those runs were.
 */
export function ownerRewrites(keys: ApiKeys): OwnerRewrite[] {
  if (keys instanceof Set) {
    return [...(keys as ReadonlySet<string>)].map((secret) => ({
      from: [secret],
      to: keyDigest(secret),
    }));
  }
  const named = keys as ReadonlyMap<string, ApiKey>;
  const tenants = new Set([...named.values()].map((k) => k.tenant));
  return [...tenants].map((tenant) => ({
    from: aliasesFor(named, tenant),
    to: tenantOwner(tenant),
  }));
}

/**
 * Parse `CORRIDOR_API_KEYS`. Either every entry is `tenant:keyId:secret`, with an
 * optional `:notAfter` in Unix seconds, or every entry is a bare key (the
 * deprecated form). Returns `undefined` for an empty value. Errors name the entry
 * by position, never by content.
 */
export function parseApiKeys(raw: string): ApiKeys | undefined {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return undefined;
  const named = entries.filter((entry) => entry.includes(":"));
  if (named.length === 0) return new Set(entries);
  if (named.length !== entries.length) {
    throw new Error(
      "CORRIDOR_API_KEYS mixes bare keys and tenant:keyId:secret entries; name every key",
    );
  }

  const keys = new Map<string, ApiKey>();
  entries.forEach((entry, i) => {
    const where = `CORRIDOR_API_KEYS entry ${i + 1}`;
    const parts = entry.split(":");
    if (parts.length !== 3 && parts.length !== 4) {
      throw new Error(`${where} must be tenant:keyId:secret or tenant:keyId:secret:notAfter`);
    }
    const [tenant, keyId, secret, notAfter] = parts as [string, string, string, string?];
    if (!NAME_RE.test(tenant) || !NAME_RE.test(keyId)) {
      throw new Error(`${where}: tenant and keyId may only use letters, digits, . _ -`);
    }
    if (!secret) throw new Error(`${where} has an empty secret`);
    if (notAfter !== undefined && !/^\d{1,12}$/.test(notAfter)) {
      throw new Error(`${where}: notAfter must be a Unix time in seconds`);
    }
    // Key ids are shared by every tenant: a log line carries the id alone.
    if (keys.has(keyId)) throw new Error(`${where} repeats the key id "${keyId}"`);
    keys.set(keyId, {
      secret,
      tenant,
      ...(notAfter !== undefined ? { notAfter: Number(notAfter) * 1000 } : {}),
    });
  });
  assertApiKeys(keys);
  return keys;
}
