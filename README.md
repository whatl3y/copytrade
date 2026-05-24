# copytrade

Aggregate stock-trade disclosures from public figures legally required to disclose: US Congress, federal judges, SEC Section 16 insiders, executive-branch officials. View who's trading what, when, and how much, in a single table.

## Apps

- `apps/api` — Express REST API
- `apps/web` — React (Vite) frontend
- `apps/workers` — node-resque background workers (one per source) + scheduler
- `packages/core` — shared Kysely models, postgres + redis clients, migrations

## Sources implemented

| Source | Person types | Cadence | Latency |
| --- | --- | --- | --- |
| SEC EDGAR atom feed (Form 3/4/5) | Company insiders (officers, directors, 10%+ owners) | every 60 s | 30–120 s after EDGAR acceptance |
| SEC EDGAR full-text search (Schedule 13D/13G) | Institutional managers, activists, 5%+ stakeholders | every 60 min | 5 business days (legal floor) |
| US House Clerk bulk ZIP (PTRs) + PDF extractor | House representatives | daily | ~24 h after PTR posted |
| US Senate eFD search | Senators | every 30 min | ~1 h after PTR posted *(eFD currently in maintenance mode — scraper waits)* |
| CourtListener financial disclosures + investments REST API | Federal judges + SCOTUS | daily | days–weeks after filing (legal lag) |

### CourtListener token (strongly recommended)

CourtListener's anonymous rate limit is **100 requests/hour**, which makes the initial backfill of judicial disclosures slow (~2.5 hours for ~250 requests). A free token raises this to **5,000/hour**. Grab one at
<https://www.courtlistener.com/help/api/rest/> and put it in `.env`:

```
COURTLISTENER_TOKEN=your_token_here
```

The ingester auto-detects the token and adjusts its per-request delay
accordingly (800 ms with token, 38 s without).

## Getting started

```bash
cp .env.example .env       # then edit SEC_USER_AGENT to identify yourself
pnpm install
docker compose up -d postgres redis
pnpm migrate
pnpm fetch:secform4        # one-shot test of SEC Form 4 ingest
pnpm dev                   # run api + web + workers in watch mode
```

## Production

```bash
docker compose up -d --build
```

API is at :8000, web at :5174.
