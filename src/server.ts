import { SETTING_KEYS } from "@openrin/core";
import { type AdminSettingsSection, defineServerPlugin } from "@openrin/plugin-kernel/server";
import { safeJsonParse } from "@openrin/server/utils";
import {
  invalidateTurnstileConfigCache,
  type StoredTurnstilePublic,
  verifyTurnstileIfEnabled,
  verifyTurnstileWithConfig,
} from "./verify.ts";

export { invalidateTurnstileConfigCache, type StoredTurnstilePublic };

export interface TurnstileService {
  verify: typeof verifyTurnstileIfEnabled;
  verifyWithConfig: typeof verifyTurnstileWithConfig;
}

declare module "@openrin/plugin-kernel/types" {
  interface Services {
    turnstile: TurnstileService;
  }
}

const turnstileSettingsSection: AdminSettingsSection & {
  cacheScope?: "full" | "none";
  affectsPublicSite?: boolean;
} = {
  id: "turnstile",
  cacheScope: "full",
  affectsPublicSite: true,
  read({ byKey }) {
    const pub = safeJsonParse<StoredTurnstilePublic>(byKey.get(SETTING_KEYS.TURNSTILE_PUBLIC), {
      enabled: false,
      siteKey: "",
    });
    const secret = safeJsonParse<string>(byKey.get(SETTING_KEYS.TURNSTILE_SECRET), "");
    return {
      enabled: Boolean(pub.enabled),
      siteKey: pub.siteKey ?? "",
      hasSecretKey: Boolean(secret),
    };
  },
  write({ input, updates }) {
    updates.push({
      key: SETTING_KEYS.TURNSTILE_PUBLIC,
      value: {
        enabled: Boolean(input.enabled),
        siteKey: String(input.siteKey ?? "").trim(),
      },
      isPublic: true,
    });
    const nextSecret = String(input.secretKey ?? "").trim();
    if (nextSecret) {
      updates.push({
        key: SETTING_KEYS.TURNSTILE_SECRET,
        value: nextSecret,
        isPublic: false,
      });
    }
  },
  afterWrite({ env, db }) {
    // Increments the global cache epoch, invalidating env.DB and all D1 session wrappers.
    invalidateTurnstileConfigCache(env.DB ?? db);
  },
};

export const turnstileServerPlugin = defineServerPlugin({
  id: "turnstile",
  name: "Turnstile Verification",
  description: "Cloudflare Turnstile human verification settings",
  version: "1.0.0",
  defaultEnabled: true,
  apply(ctx) {
    ctx.provide("turnstile", {
      verify: verifyTurnstileIfEnabled,
      verifyWithConfig: verifyTurnstileWithConfig,
    });
    ctx.on("admin:settings-sections", (sections) => [...sections, turnstileSettingsSection]);
  },
});

export default turnstileServerPlugin;
