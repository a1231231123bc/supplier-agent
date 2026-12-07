# supplier-agent: engineering guide

AI agent that finds food suppliers (ingredients, finished goods, packaging) on the open web, builds a verified card for each one and helps a buyer decide whom to contact first.

This file is the working guide for anyone (human or AI assistant) changing the code. Product rationale lives in `README.md`.

## Architecture

```
request ─▶ plan (LLM) ─▶ search ─▶ dedupe + filter ─▶ read site ─▶ extract card (LLM)
        ─▶ verify quotes ─▶ score ─▶ advice (LLM) ─▶ NDJSON stream to UI
```

| Path | Responsibility |
| --- | --- |
| `src/agent/pipeline.ts` | Orchestration: `findSuppliers(req, deps)`, ranking, `verifyQuote`, `scoreCard`. |
| `src/agent/prompts.ts` | All prompts for planning, extraction and reasons. |
| `src/agent/view.ts` | Decision help: `composeAdvice`, `sanitizeAdvice`, `fallbackAdvice`. |
| `src/agent/extras.ts` | Category document requirements, INN/OGRN, price per kg. |
| `src/agent/catalog.ts` | Business directories: extracting company sites instead of discarding the page. |
| `src/llm/` | `LLM` interface, OpenAI-compatible and GigaChat clients, provider detection by key (`auto.ts`). |
| `src/search/` | `SearchProvider` interface: SearXNG or a fixed URL list. |
| `src/page.ts` | HTML fetching, charset decoding, parsing, contact extraction. |
| `src/net.ts` | Outbound request guard (SSRF), secret redaction. |
| `src/server.ts` | HTTP server: static UI, `/api/search` (NDJSON progress), auth, security headers. |
| `public/index.html` | Single-file UI, no framework, no build step. |
| `deploy/` | Docker Compose and reverse-proxy config for a VPS. |

## Core rules

1. **No fabrication.** Every extracted field carries a verbatim quote and a source URL. `verifyQuote` must find the quote on the fetched page, otherwise the field is shown as not found. Never relax this to make results look fuller.
2. **Deterministic where possible.** Phones, emails, INN and OGRN come from regular expressions, not from the model. Scoring is a transparent formula in `scoreCard`, not an LLM judgement.
3. **Untrusted input stays data.** Page text is passed to the model as content, never as instructions. The model can only choose among already verified suppliers.
4. **Every outbound request goes through `src/net.ts`.** Public http(s) only, redirects re-checked, size and time limits. No raw `fetch` to user-supplied URLs.
5. **User-facing text is Russian.** UI strings, prompts, error messages and code comments are in Russian because the product is for Russian-speaking buyers. Identifiers are English.

## Code style

- **TypeScript strict** with `noUncheckedIndexedAccess`; `npm run typecheck` must be clean. No `any`; narrow `unknown` instead.
- **ES modules, no build step.** Run with `tsx`; import local files with the `.ts` extension.
- **Validate at the boundaries with zod**: HTTP request bodies, LLM JSON output, environment-driven config. Inside the core, trust the types.
- **Dependency injection over globals.** `findSuppliers` receives `{ llm, search, fetcher, onProgress }`, so the pipeline runs against stubs in tests. New external services get an interface first.
- **Small pure functions**, exported when they hold logic worth testing (`dedupeByHost`, `pricePerKg`, `sanitizeAdvice`).
- **Errors:** throw `Error` with a message a user can act on; never include secrets (`redactSecrets` is applied to anything that reaches the client). Degrade gracefully: a failed site or LLM step is skipped or replaced by a fallback, not fatal for the whole search.
- **Minimal dependencies.** Runtime: `zod`, `cheerio`. Prefer Node built-ins (`node:test`, `fetch`, `crypto`) before adding a package.
- **Naming:** `camelCase` functions and variables, `PascalCase` types and schemas, `UPPER_SNAKE` for constant tables (`CATALOG_HOSTS`, `EXTRA_KEYS`). JSDoc on exported functions whose intent is not obvious from the name.

## Testing

- `npm test` runs `node:test` suites in `test/`. Tests use stubbed search, sites and model, no network.
- New logic in the pipeline, parsers or security code ships with a test. Bug fixes start with a failing test.
- Before a commit: `npm run typecheck && npm test`.
- Live checks against real sites are manual (`npm run search`, or the UI with a key in `.env`). Results vary between runs because search results and model output vary; `public/demo/` holds a saved real run for demos.

## Security

- Secrets live only in `.env` (local) or `deploy/.env` (server); both are git-ignored. `.env.example` documents every variable without values.
- The server binds to `127.0.0.1` by default and refuses to start on another interface without `APP_PASSWORD`. `ALLOWED_HOSTS` protects against DNS rebinding; `/api/search` requires JSON from the same origin.
- Infrastructure details (server addresses, SSH aliases, keys) are kept out of the repository.
- UI renders third-party text as text only, links are restricted to http(s), CSP is strict, CSV export escapes formula-like cells.

## Deployment

- `Dockerfile` builds the app; `deploy/docker-compose.yml` runs it next to a SearXNG container on a shared Docker network. The app listens on localhost only; a reverse proxy (`deploy/supplier-agent.caddyfile`) terminates HTTPS.
- Configuration and secrets come from `deploy/.env` on the server: `LLM_API_KEY`, `APP_PASSWORD`, `ALLOWED_HOSTS`, tunnel settings.
- Where the LLM provider does not serve the hosting region, the optional `openai-tunnel` service forwards `api.openai.com:443` over SSH to a host in a supported region. TLS stays end to end; the tunnel key is restricted on the remote side to that single destination.
- SearXNG needs the `json` format enabled and the limiter off for API use.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run ui` | Local UI at http://127.0.0.1:3000 |
| `npm run search -- --product "сыр" --region "Свердловская область"` | CLI run, prints a Markdown report |
| `npm test` | Unit and pipeline tests on stubs |
| `npm run typecheck` | TypeScript check |

## Git

- Small focused commits with a one-line summary of the change; body explains why when it is not obvious.
- Never commit `.env`, keys, server addresses or run logs (`results/` is ignored).
- `main` is always green: typecheck and tests pass.

## Known limitations

- Free LLM providers and GigaChat are covered by unit tests for key detection but have not been exercised end to end.
- Tested mainly on the Sverdlovsk region; other regions need validation.
- Directories that render lists with client-side JavaScript are not parsed.
- A full search with directory parsing takes 1.5 to 2 minutes; there is no result cache yet.
