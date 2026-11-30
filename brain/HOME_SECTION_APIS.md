# Home section APIs

Dedicated public section endpoints still exist for tools / Postman / optional clients.

## Storefront home (current)

Storefront uses the simple scoped home APIs only:

```bash
GET /api/store/content/home?scope=above
GET /api/store/content/home?scope=below
GET /api/store/meta
```

No client-side progressive section waterfall / session instant-cache on the storefront.

## Optional per-section endpoints

| Section | API |
|---------|-----|
| Home video | `GET /api/store/content/hero-video` |
| Home banner | `GET /api/store/content/home-banners` |
| Hero ticker | `GET /api/store/content/hero-ticker` |
| About | `GET /api/store/content/about` |
| Best Sellers | `GET /api/store/content/bestsellers` |
| Intention | `GET /api/store/content/intention` |
| Rashi | `GET /api/store/content/rashi` |
| Category tiles | `GET /api/store/content/category-tiles` |
| Featured finds | `GET /api/store/content/featured-finds` |
| Screen-to-space | `GET /api/store/content/screen-to-space` |
| Testimonials | `GET /api/store/content/testimonials` |
| Remedies 3D | `GET /api/store/content/remedies-3d` |
| FAQs | `GET /api/store/content/faqs` |
