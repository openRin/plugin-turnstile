import { defineAdminPlugin } from "@openrin/plugin-kernel/admin";
import { defineAsyncComponent } from "vue";

const TurnstileSettingsSection = defineAsyncComponent(
  () => import("./TurnstileSettingsSection.vue"),
);

export const turnstileAdminPlugin = defineAdminPlugin({
  id: "turnstile",
  inject: ["admin"],
  apply(ctx) {
    const admin = ctx.require("admin");
    ctx.onDispose(
      admin.addSlot("settings:sections", {
        id: "turnstile-settings",
        component: TurnstileSettingsSection,
        order: 50,
        titleKey: "adminSettings.moderationSection",
        group: "security",
        keywords: ["turnstile", "captcha", "bot", "spam"],
      }),
    );
  },
});

export default turnstileAdminPlugin;
