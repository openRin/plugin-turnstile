# Turnstile 人机验证

`@openrin/plugin-turnstile`（插件 ID：`turnstile`）是独立维护的 Cloudflare Turnstile 插件，以微内核 DI 服务（`turnstile`）的形式提供服务端 Siteverify 校验与管理后台配置界面，供评论、友链申请、联系表单或任意公开提交接口复用。

## 安装方式

本插件已从 `@openrin/sdk` 与 Rin 默认内置列表中拆分为独立插件，按需通过 `RIN_PLUGINS` 安装：

```bash
RIN_PLUGINS="openRin/plugin-turnstile#main"
```

## 界面预览

![审核与人机验证设置页中的 Cloudflare Turnstile 开关](/screenshots/plugin-turnstile-admin.webp)

## 用途与启用时机

- **何时启用**：当应用包含公开匿名表单（评论、提交、反馈等）且需要防机器人验证时启用。
- **锁定状态**：可选插件（`"locked": false`，`"defaultEnabled": true`）；禁用或未配置 Site Key / Secret Key 时，校验逻辑会自动静默跳过。

## 清单与能力

| 字段 | 值 |
| :--- | :--- |
| **Plugin ID** | `turnstile` |
| **Package** | `@openrin/plugin-turnstile` |
| **仓库** | `openRin/plugin-turnstile` |
| **目标入口** | `server`: `./src/server.ts`，`admin`: `./src/admin.ts` |
| **声明路由（`serverCapabilities.routes`）** | `[]`（无独立 HTTP 路由） |
| **订阅事件（`serverCapabilities.events`）** | `admin:settings-sections` |
| **提供服务（`serverCapabilities.providesServices`）** | `["turnstile"]` |

### 提供的 DI 服务：`TurnstileService`

服务契约由 `@openrin/plugin-kernel/server` 定义并挂载到 `Services["turnstile"]`：

```ts
export interface StoredTurnstilePublic {
  enabled: boolean;
  siteKey: string;
}

export interface TurnstileService {
  verify(
    db: RinD1Database,
    token: string | undefined,
    remoteIp: string | undefined,
    bypassForAdmin: boolean,
    fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  ): Promise<void>;

  verifyWithConfig(
    pub: StoredTurnstilePublic,
    secret: string,
    token: string | undefined,
    remoteIp: string | undefined,
    fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  ): Promise<void>;
}
```

- **`verify(...)`**：自动从 `site_settings` 读取 `turnstile.public` 与 `turnstile.secret`；若 `bypassForAdmin === true`、未启用或密钥不完整则直接放行。
- **`verifyWithConfig(...)`**：直接复用路由已在 `db.batch` 中预读的配置，省去一次 D1 往返。
- **校验端点与错误码**：两者均请求 `https://challenges.cloudflare.com/turnstile/v0/siteverify`，失败时抛出本地化 `AppError`（`turnstile.required`、`turnstile.unavailable`、`turnstile.failed`，HTTP `400`）。

### 站点设置段（`admin:settings-sections`）

- **Section ID**：`turnstile`（无独立数据库表，存储于内核 `site_settings`）
- **存储键**：
  - `SETTING_KEYS.TURNSTILE_PUBLIC`（`turnstile.public`，`isPublic: true`）：`{ enabled: boolean, siteKey: string }`，自动映射至 `PublicSiteConfig.turnstileSiteKey`
  - `SETTING_KEYS.TURNSTILE_SECRET`（`turnstile.secret`，`isPublic: false`）：Secret Key 字符串（留空保存自动保留，读取时仅返回 `hasSecretKey: boolean`）

## 后台界面与域名白名单

- **设置插槽**：向 `settings:sections` 挂载 `TurnstileSettingsSection.vue`（ID：`turnstile-settings`，`order: 50`），配置入口为 `https://blog.example.com/admin/settings`。
- **多语言文案**：通过 `admin.addMessages` 注册 `adminModules.mod_turnstile`（`en` / `zh-CN` / `zh-TW` / `ja`）。
- **Cloudflare Dashboard 白名单**：在 **Turnstile → Add Widget → Hostname Management** 中加入生产域名（如 `blog.example.com`）与可选本地开发域名（`localhost`）。

## 其他插件如何扩展或集成

### 1. 在 `rin.plugin.json` 中声明 `requiresServices`

因为 `plugin-turnstile` 本身没有路由，消费它的插件必须在清单中声明 `requiresServices: ["turnstile"]`，确保 AOT 分发表在你的路由被请求时自动激活 `turnstile`：

```json
{
  "serverCapabilities": {
    "routes": ["/v1/feedback"],
    "requiresServices": ["turnstile"]
  }
}
```

### 2. 服务端可选注入并执行校验

```ts
import { Router } from "@openrin/contracts/router";
import { defineServerPlugin, type TurnstileService } from "@openrin/plugin-kernel/server";
import type { ServerEnv } from "@openrin/server";

export default defineServerPlugin({
  id: "feedback",
  inject: { required: ["router"], optional: ["turnstile"] },
  apply(ctx) {
    const router = ctx.require("router");
    const app = new Router<ServerEnv>();

    app.post("/", async (c) => {
      const body = (await c.req.json()) as { message: string; turnstileToken?: string };
      const user = c.get("user");
      const turnstile = ctx.service("turnstile") as TurnstileService | undefined;

      if (turnstile) {
        await turnstile.verify(
          c.get("db"),
          body.turnstileToken,
          c.req.header("CF-Connecting-IP") ?? undefined,
          user?.role === "admin",
        );
      }

      return c.json({ ok: true });
    });

    ctx.onDispose(router.route("/v1/feedback", app));
  },
});
```

### 3. 前端客户端岛屿渲染 Turnstile 小组件

从 SSR 站点上下文获取 `site.turnstileSiteKey`，在岛屿脚本中直接使用 `@openrin/ui/dom` 提供的 `createTurnstileWidget`：

```ts
import { createTurnstileWidget } from "@openrin/ui/dom";

let turnstileToken = "";
if (props.turnstileSiteKey) {
  const widget = createTurnstileWidget(props.turnstileSiteKey, (token) => {
    turnstileToken = token;
  });
  formEl.append(widget.element);
  // 提交失败时调用 widget.reset()，卸载时调用 widget.destroy()
}
```

<details>
<summary>展开源码目录结构</summary>

```text
plugin-turnstile/
├── package.json
├── rin.plugin.json
└── src/
    ├── server.ts                      # 注册 turnstile 服务与 admin:settings-sections
    ├── verify.ts                      # verifyTurnstileIfEnabled & verifyTurnstileWithConfig
    ├── admin.ts                       # 注册 settings:sections 插槽与模块文案
    └── TurnstileSettingsSection.vue   # 后台设置页 Turnstile 配置卡片
```

</details>
