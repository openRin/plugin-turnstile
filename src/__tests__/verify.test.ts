import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { RinD1Database } from "@openrin/contracts";
import { SETTING_KEYS } from "@openrin/core";
import { invalidateTurnstileConfigCache, verifyTurnstileIfEnabled } from "../verify.ts";

function createCountingDb(sqlite: Database) {
  let queries = 0;
  const wrapStmt = (sql: string, params: unknown[] = []) => ({
    bind: (...next: unknown[]) => wrapStmt(sql, next),
    all: async <T = unknown>() => {
      queries += 1;
      const results = sqlite.query(sql).all(...(params as [])) as T[];
      return { success: true, results, meta: {} };
    },
  });
  const db = {
    prepare: (sql: string) => wrapStmt(sql),
  } as unknown as RinD1Database;
  return { db, getQueries: () => queries };
}

describe("turnstile config cache", () => {
  test("caches turnstile.public + turnstile.secret for 30s and clears on invalidation", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE site_settings (key TEXT PRIMARY KEY, value_json TEXT)");
    sqlite
      .prepare("INSERT INTO site_settings (key, value_json) VALUES (?, ?)")
      .run(SETTING_KEYS.TURNSTILE_PUBLIC, JSON.stringify({ enabled: true, siteKey: "site-k" }));
    sqlite
      .prepare("INSERT INTO site_settings (key, value_json) VALUES (?, ?)")
      .run(SETTING_KEYS.TURNSTILE_SECRET, JSON.stringify("secret-k"));

    const { db, getQueries } = createCountingDb(sqlite);
    const okFetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });

    await verifyTurnstileIfEnabled(db, "tok-1", "127.0.0.1", false, okFetch);
    await verifyTurnstileIfEnabled(db, "tok-2", "127.0.0.1", false, okFetch);
    expect(getQueries()).toBe(1);

    // Update setting in DB; cache still holds previous value until invalidated
    sqlite
      .prepare("UPDATE site_settings SET value_json = ? WHERE key = ?")
      .run(JSON.stringify({ enabled: false, siteKey: "" }), SETTING_KEYS.TURNSTILE_PUBLIC);
    await expect(verifyTurnstileIfEnabled(db, "", "127.0.0.1", false, okFetch)).rejects.toThrow(
      /turnstile\.required/,
    );
    expect(getQueries()).toBe(1);

    // Invalidating cache (same path as afterWrite) refreshes from DB
    invalidateTurnstileConfigCache(db);
    await verifyTurnstileIfEnabled(db, "", "127.0.0.1", false, okFetch);
    expect(getQueries()).toBe(2);
  });

  test("maps network errors and non-OK responses to turnstile.unavailable and cancels body", async () => {
    const { verifyTurnstileWithConfig } = await import("../verify.ts");
    let cancelled = false;
    const errorFetch = async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 503 },
      );

    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        "tok-1",
        "127.0.0.1",
        errorFetch,
      ),
    ).rejects.toThrow(/turnstile\.unavailable/);
    expect(cancelled).toBe(true);

    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        "tok-1",
        "127.0.0.1",
        async () => {
          throw new DOMException("Timed out", "TimeoutError");
        },
      ),
    ).rejects.toThrow(/turnstile\.unavailable/);
  });
});
