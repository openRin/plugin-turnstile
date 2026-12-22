import type { RinD1Database } from "@openrin/contracts";
import { SETTING_KEYS } from "@openrin/core";
import { AppError } from "@openrin/server/errors";
import { safeJsonParse } from "@openrin/server/utils";

export interface StoredTurnstilePublic {
  enabled: boolean;
  siteKey: string;
}

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_CONFIG_CACHE_TTL_MS = 30_000;

interface CachedTurnstileConfig {
  readonly pub: StoredTurnstilePublic;
  readonly secret: string;
  readonly expiresAt: number;
}

const turnstileConfigCache = new WeakMap<object, CachedTurnstileConfig>();

function toWeakMapKey(candidate: unknown): object | null {
  return candidate !== null && typeof candidate === "object" ? candidate : null;
}

export function invalidateTurnstileConfigCache(db?: unknown): void {
  const key = toWeakMapKey(db);
  if (key) {
    turnstileConfigCache.delete(key);
  }
}

export async function verifyTurnstileWithConfig(
  pub: StoredTurnstilePublic,
  secret: string,
  token: string | undefined,
  remoteIp: string | undefined,
  fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  if (!pub.enabled || !pub.siteKey.trim() || !secret.trim()) {
    return;
  }

  const trimmedToken = token?.trim() ?? "";
  if (!trimmedToken) {
    throw new AppError("VALIDATION_ERROR", 400, "turnstile.required");
  }

  const form = new URLSearchParams({
    secret: secret.trim(),
    response: trimmedToken,
  });
  if (remoteIp) {
    form.set("remoteip", remoteIp);
  }

  let response: Response;
  try {
    response = await fetchFn(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new AppError("VALIDATION_ERROR", 400, "turnstile.unavailable");
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {
      // Best-effort stream cleanup before throwing turnstile.unavailable.
    });
    throw new AppError("VALIDATION_ERROR", 400, "turnstile.unavailable");
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new AppError("VALIDATION_ERROR", 400, "turnstile.unavailable");
  }
  if (!data || typeof data !== "object" || (data as { success?: unknown }).success !== true) {
    throw new AppError("VALIDATION_ERROR", 400, "turnstile.failed");
  }
}

export async function verifyTurnstileIfEnabled(
  db: RinD1Database,
  token: string | undefined,
  remoteIp: string | undefined,
  bypassForAdmin: boolean,
  fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  if (bypassForAdmin) return;

  const key = toWeakMapKey(db);
  const now = Date.now();
  let pub: StoredTurnstilePublic;
  let secret: string;

  const cached = key ? turnstileConfigCache.get(key) : undefined;
  if (cached && cached.expiresAt > now) {
    pub = cached.pub;
    secret = cached.secret;
  } else {
    const res = await db
      .prepare("SELECT key, value_json FROM site_settings WHERE key IN (?, ?)")
      .bind(SETTING_KEYS.TURNSTILE_PUBLIC, SETTING_KEYS.TURNSTILE_SECRET)
      .all<{ key: string; value_json: string }>();

    const map = new Map((res.results ?? []).map((r) => [r.key, r.value_json]));
    pub = safeJsonParse<StoredTurnstilePublic>(map.get(SETTING_KEYS.TURNSTILE_PUBLIC), {
      enabled: false,
      siteKey: "",
    });
    secret = safeJsonParse<string>(map.get(SETTING_KEYS.TURNSTILE_SECRET), "");
    if (key) {
      turnstileConfigCache.set(key, {
        pub,
        secret,
        expiresAt: now + TURNSTILE_CONFIG_CACHE_TTL_MS,
      });
    }
  }

  await verifyTurnstileWithConfig(pub, secret, token, remoteIp, fetchFn);
}
