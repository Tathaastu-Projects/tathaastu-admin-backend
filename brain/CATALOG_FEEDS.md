# Catalog CSV feeds

See workspace `brain/CATALOG_FEEDS.md`.

- `GET /feeds/meta.csv`
- `GET /feeds/google.csv`
- Also under `/api/store/feeds/*.csv` for internal fetch
- Optional query `?site=https://siddhmantrit.com` so product/image URLs use the public domain
- CAPI: `POST /api/store/meta/events` — no-op until `META_CAPI_ACCESS_TOKEN` is set
