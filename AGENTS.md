# AGENTS.md — plugin-turnstile

Standalone OpenRin plugin (`@openrin/plugin-turnstile`, ID: `turnstile`).

## Scope & Architecture
- Sole source of truth for Cloudflare Turnstile Siteverify validation and Admin Settings UI.
- Provides micro-kernel DI service `turnstile` (`TurnstileService`); exposes no standalone HTTP routes.
- Keep `StoredTurnstilePublic` and `TurnstileService` structurally aligned with `@openrin/plugin-kernel/server`.
- Strictly no `any`, keep non-test source files `<300` lines, and keep `docs/zh_CN/` and `docs/en_US/` in sync.

## Verification
```bash
bun run lint
bun run check
bun run test
```
