# GET /api/store/filters

One API that returns **all catalog filters** + currently available values.

## Curl

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/filters"
```

Local:

```bash
curl --location "http://localhost:3024/api/store/filters"
```

Scoped to a category:

```bash
curl --location "https://storebackend.abhimantritstore.com/api/store/filters?category=rudraksha"
```

## Response

- `data.filters` — every filter key (type, label, values/range, example)
- `data.available` — live facet values + counts from listed products
- `data.sortOptions` — sort enums
- `data.pagination` — defaults (`page=1`, `limit=24`, `maxLimit=100`)
- `data.exampleUrl` — sample catalog URL
- `data.catalogEndpoint` — `/api/store/catalog` (apply filters here)

## Apply filters

Use keys from this response on:

```text
GET /api/store/catalog?...
```

Postman: `brain/STORE_CATALOG_APIS.postman_collection.json` → folder **1 Category + All Filters**.
