import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { RinD1Database } from "@openrin/contracts";
import { SETTING_KEYS } from "@openrin/core";
import {
  invalidateTurnstileConfigCache,
  verifyTurnstileIfEnabled,
  verifyTurnstileWithConfig,
} from "../verify.ts";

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

function createSettingsDb(pubJson: string | null, secretJson: string | null) {
  const sqlite = new Database(":memory:");
  sqlite.exec("CREATE TABLE site_settings (key TEXT PRIMARY KEY, value_json TEXT)");
  if (pubJson !== null) {
    sqlite
      .prepare("INSERT INTO site_settings (key, value_json) VALUES (?, ?)")
      .run(SETTING_KEYS.TURNSTILE_PUBLIC, pubJson);
  }
  if (secretJson !== null) {
    sqlite
      .prepare("INSERT INTO site_settings (key, value_json) VALUES (?, ?)")
      .run(SETTING_KEYS.TURNSTILE_SECRET, secretJson);
  }
  return createCountingDb(sqlite);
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

  test("invalidating via env.DB clears cached config populated by a distinct D1 session wrapper", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE site_settings (key TEXT PRIMARY KEY, value_json TEXT)");
    sqlite
      .prepare("INSERT INTO site_settings (key, value_json) VALUES (?, ?)")
      .run(SETTING_KEYS.TURNSTILE_PUBLIC, JSON.stringify({ enabled: true, siteKey: "site-k" }));
    sqlite
      .prepare("INSERT INTO site_settings (key, value_json) VALUES (?, ?)")
      .run(SETTING_KEYS.TURNSTILE_SECRET, JSON.stringify("secret-k"));

    const envDb = createCountingDb(sqlite);
    const sessionDb = createCountingDb(sqlite);
    expect(envDb.db).not.toBe(sessionDb.db);

    const okFetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });

    // Populate cache via session wrapper object (distinct identity from env.DB)
    await verifyTurnstileIfEnabled(sessionDb.db, "tok-1", "127.0.0.1", false, okFetch);
    await verifyTurnstileIfEnabled(sessionDb.db, "tok-2", "127.0.0.1", false, okFetch);
    expect(sessionDb.getQueries()).toBe(1);

    // Also populate env.DB entry so both wrappers are cached
    await verifyTurnstileIfEnabled(envDb.db, "tok-3", "127.0.0.1", false, okFetch);
    expect(envDb.getQueries()).toBe(1);

    // Disable Turnstile in DB; session wrapper still serves stale cached config
    sqlite
      .prepare("UPDATE site_settings SET value_json = ? WHERE key = ?")
      .run(JSON.stringify({ enabled: false, siteKey: "" }), SETTING_KEYS.TURNSTILE_PUBLIC);
    await expect(
      verifyTurnstileIfEnabled(sessionDb.db, "", "127.0.0.1", false, okFetch),
    ).rejects.toThrow(/turnstile\.required/);
    expect(sessionDb.getQueries()).toBe(1);

    // Invalidating via env.DB bumps the global cache epoch and immediately clears sessionDb's entry
    invalidateTurnstileConfigCache(envDb.db);
    await verifyTurnstileIfEnabled(sessionDb.db, "", "127.0.0.1", false, okFetch);
    expect(sessionDb.getQueries()).toBe(2);
    expect(envDb.getQueries()).toBe(1);
  });

  test("in-flight read started before invalidation does not repopulate stale cache", async () => {
    let queries = 0;
    let enabled = true;
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });

    const wrapStmt = () => ({
      bind: () => wrapStmt(),
      all: async <T = unknown>() => {
        queries += 1;
        const snapshotEnabled = enabled;
        if (queries === 1) {
          await firstReadGate;
        }
        const results = [
          {
            key: SETTING_KEYS.TURNSTILE_PUBLIC,
            value_json: JSON.stringify({
              enabled: snapshotEnabled,
              siteKey: snapshotEnabled ? "site-k" : "",
            }),
          },
          { key: SETTING_KEYS.TURNSTILE_SECRET, value_json: JSON.stringify("secret-k") },
        ] as T[];
        return { success: true, results, meta: {} };
      },
    });
    const db = { prepare: () => wrapStmt() } as unknown as RinD1Database;
    const otherWrapper = { prepare: () => wrapStmt() } as unknown as RinD1Database;
    const okFetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });

    const inFlight = verifyTurnstileIfEnabled(db, "tok-1", "127.0.0.1", false, okFetch);
    // Wait a tick so the first read enters the gate
    await Promise.resolve();

    enabled = false;
    invalidateTurnstileConfigCache(otherWrapper);
    releaseFirstRead();
    await inFlight;

    // Next call must re-query rather than serving the stale in-flight result
    await verifyTurnstileIfEnabled(db, "", "127.0.0.1", false, okFetch);
    expect(queries).toBe(2);
  });

  test("bypassForAdmin skips DB lookup and fetch", async () => {
    const { db, getQueries } = createSettingsDb(
      JSON.stringify({ enabled: true, siteKey: "site-k" }),
      JSON.stringify("secret-k"),
    );
    let fetchCalled = false;
    await verifyTurnstileIfEnabled(db, undefined, "127.0.0.1", true, async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });
    expect(getQueries()).toBe(0);
    expect(fetchCalled).toBe(false);
  });

  test("malformed DB settings do not throw TypeError and safely bypass", async () => {
    const cases: Array<[string | null, string | null]> = [
      [JSON.stringify({ enabled: true }), JSON.stringify("secret-k")],
      [JSON.stringify({ enabled: true, siteKey: 12345 }), JSON.stringify("secret-k")],
      [JSON.stringify({ enabled: true, siteKey: "site-k" }), JSON.stringify(12345)],
      [JSON.stringify({ enabled: true, siteKey: "site-k" }), JSON.stringify({ nested: true })],
      ["null", JSON.stringify("secret-k")],
    ];

    for (const [pubJson, secretJson] of cases) {
      const { db } = createSettingsDb(pubJson, secretJson);
      let fetchCalled = false;
      await verifyTurnstileIfEnabled(db, undefined, "127.0.0.1", false, async () => {
        fetchCalled = true;
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      });
      expect(fetchCalled).toBe(false);
    }
  });
});

describe("verifyTurnstileWithConfig", () => {
  test("blank config bypasses verification without calling fetch", async () => {
    let fetchCalled = false;
    const spyFetch = async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    await verifyTurnstileWithConfig(
      { enabled: false, siteKey: "site-k" },
      "secret-k",
      "",
      undefined,
      spyFetch,
    );
    await verifyTurnstileWithConfig(
      { enabled: true, siteKey: "   " },
      "secret-k",
      "",
      undefined,
      spyFetch,
    );
    await verifyTurnstileWithConfig(
      { enabled: true, siteKey: "site-k" },
      "   ",
      "",
      undefined,
      spyFetch,
    );
    expect(fetchCalled).toBe(false);
  });

  test("rejects empty or whitespace-only token with turnstile.required", async () => {
    let fetchCalled = false;
    const spyFetch = async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        undefined,
        "127.0.0.1",
        spyFetch,
      ),
    ).rejects.toThrow(/turnstile\.required/);
    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        "   ",
        "127.0.0.1",
        spyFetch,
      ),
    ).rejects.toThrow(/turnstile\.required/);
    expect(fetchCalled).toBe(false);
  });

  test("requires strict boolean success === true", async () => {
    const nonBooleanTruePayloads = [{ success: "true" }, { success: 1 }, { success: null }];

    for (const payload of nonBooleanTruePayloads) {
      await expect(
        verifyTurnstileWithConfig(
          { enabled: true, siteKey: "site-k" },
          "secret-k",
          "tok-1",
          "127.0.0.1",
          async () => new Response(JSON.stringify(payload), { status: 200 }),
        ),
      ).rejects.toThrow(/turnstile\.failed/);
    }
  });

  test("maps malformed JSON and invalid UTF-8 to turnstile.unavailable", async () => {
    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        "tok-1",
        "127.0.0.1",
        async () => new Response("{not valid json", { status: 200 }),
      ),
    ).rejects.toThrow(/turnstile\.unavailable/);

    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        "tok-1",
        "127.0.0.1",
        async () => new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 }),
      ),
    ).rejects.toThrow(/turnstile\.unavailable/);
  });

  test("rejects oversized response bodies (>16KB) and cancels stream", async () => {
    let headerCancelled = false;
    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        "tok-1",
        "127.0.0.1",
        async () =>
          new Response(
            new ReadableStream({
              cancel() {
                headerCancelled = true;
              },
            }),
            {
              status: 200,
              headers: { "content-length": String(16 * 1024 + 1) },
            },
          ),
      ),
    ).rejects.toThrow(/turnstile\.unavailable/);
    expect(headerCancelled).toBe(true);

    let streamCancelled = false;
    const chunk = new Uint8Array(8 * 1024);
    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        "tok-1",
        "127.0.0.1",
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(chunk);
                controller.enqueue(chunk);
                controller.enqueue(chunk);
              },
              cancel() {
                streamCancelled = true;
              },
            }),
            { status: 200 },
          ),
      ),
    ).rejects.toThrow(/turnstile\.unavailable/);
    expect(streamCancelled).toBe(true);
  });

  test("sets redirect: manual and rejects 3xx responses while cancelling body", async () => {
    let capturedRedirect: RequestRedirect | undefined;
    let cancelled = false;

    await expect(
      verifyTurnstileWithConfig(
        { enabled: true, siteKey: "site-k" },
        "secret-k",
        "tok-1",
        "127.0.0.1",
        async (_input, init) => {
          capturedRedirect = init?.redirect;
          return new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
            { status: 302, headers: { Location: "https://example.invalid/evil" } },
          );
        },
      ),
    ).rejects.toThrow(/turnstile\.unavailable/);

    expect(capturedRedirect).toBe("manual");
    expect(cancelled).toBe(true);
  });

  test("maps network errors and non-OK responses to turnstile.unavailable and cancels body", async () => {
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
