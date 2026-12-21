# @openrin/plugin-turnstile

Standalone Cloudflare Turnstile human verification plugin (`id: "turnstile"`) for OpenRin.

Provides the optional micro-kernel DI service `turnstile` (`TurnstileService`) and an Admin Settings UI section for public forms and login flows.

## Install

```bash
RIN_PLUGINS="openRin/plugin-turnstile#main"
```

See [docs/en_US/index.md](./docs/en_US/index.md) or [docs/zh_CN/index.md](./docs/zh_CN/index.md) for full integration details.

## Development

```bash
bun install
bun run lint
bun run check
bun run test
```
