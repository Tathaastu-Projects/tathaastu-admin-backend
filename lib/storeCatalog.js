const Product = require("../models/Product");

const CATEGORIES = [
  "crystal-bracelets",
  "rudraksha",
  "crystal-anklets",
  "tumbles",
  "crystal-trees",
  "pyramids",
  "loose-stones",
  "mala",
  "photo-frames",
  "other",
];

const INTENTIONS = [
  "Peace",
  "Wealth",
  "Health",
  "Protection",
  "Relationship",
  "Success",
  "Spirituality",
];

const INTENTION_BY_LOWER = Object.fromEntries(
  INTENTIONS.map((name) => [name.toLowerCase(), name])
);
INTENTION_BY_LOWER.love = "Relationship";

/** Canonical storefront path: /intention/spirituality */
function intentionHref(name) {
  const canonical = INTENTION_BY_LOWER[String(name || "").trim().toLowerCase()] || String(name || "");
  return `/intention/${canonical.toLowerCase()}`;
}

function resolveIntention(value) {
  return INTENTION_BY_LOWER[String(value || "").trim().toLowerCase()] || null;
}

const ZODIAC_SIGNS = [
  "Aries",
  "Taurus",
  "Gemini",
  "Cancer",
  "Leo",
  "Virgo",
  "Libra",
  "Scorpio",
  "Sagittarius",
  "Capricorn",
  "Aquarius",
  "Pisces",
];

const SORT_OPTIONS = {
  featured: { isFeatured: -1, isBestSeller: -1, createdAt: -1 },
  best_selling: { isBestSeller: -1, isFeatured: -1, createdAt: -1 },
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  title_asc: { title: 1 },
  title_desc: { title: -1 },
  price_asc: { effectiveSalePrice: 1, createdAt: -1 },
  price_desc: { effectiveSalePrice: -1, createdAt: -1 },
  discount_desc: { effectiveDiscountPercent: -1, createdAt: -1 },
};

const SORT_LABELS = {
  featured: "Featured (Most Relevant)",
  best_selling: "Best Selling",
  newest: "Newest",
  oldest: "Oldest",
  title_asc: "Title A–Z",
  title_desc: "Title Z–A",
  price_asc: "Price: Low to High",
  price_desc: "Price: High to Low",
  discount_desc: "Biggest discount",
};

function sortOptionList(preferred = Object.keys(SORT_OPTIONS)) {
  return preferred
    .filter((value) => SORT_OPTIONS[value])
    .map((value) => ({
      value,
      label: SORT_LABELS[value] || value.replace(/_/g, " "),
    }));
}

function toList(value) {
  if (value == null || value === "") return [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => String(item).split(",")).map((s) => s.trim()).filter(Boolean);
  }
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function toNumber(value, fallback = null) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** "Crystal Bracelets" / "crystal_bracelet" / "crystal-bracelet" -> "crystal-bracelets" */
function resolveCategory(value) {
  const slug = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!slug) return null;
  if (CATEGORIES.includes(slug)) return slug;
  // tolerate singular / plural differences
  const alt = slug.endsWith("s") ? slug.slice(0, -1) : `${slug}s`;
  if (CATEGORIES.includes(alt)) return alt;
  return null;
}

/** Split free text / slug into search tokens: "pyrite-anklet for wealth" -> [pyrite, anklet, for, wealth] */
function searchTokens(q) {
  return String(q || "")
    .toLowerCase()
    .split(/[\s\-_/|,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 8);
}

/**
 * Mongo clause for free-text search. Every token must match at least one field
 * (title, slug, sku, tags, category, intentions, description, stone), so both
 * "crystal bracelet" and "crystal-bracelet" (slug style) work.
 */
function buildSearchClause(q) {
  const tokens = searchTokens(q);
  if (!tokens.length) return null;
  const fields = [
    "title",
    "slug",
    "sku",
    "shortDescription",
    "description",
    "category",
    "tags",
    "intentions",
    "attributes.stone",
    "attributes.color",
  ];
  return {
    $and: tokens.map((token) => {
      const rx = new RegExp(escapeRegex(token), "i");
      return { $or: fields.map((field) => ({ [field]: rx })) };
    }),
  };
}

function parseCatalogQuery(query = {}) {
  const categories = [
    ...new Set(
      toList(query.category || query.categories)
        .map((c) => resolveCategory(c))
        .filter(Boolean),
    ),
  ];
  const intentions = toList(query.intention || query.intentions)
    .map((i) => resolveIntention(i))
    .filter(Boolean);
  const zodiac = toList(query.zodiac);
  const stone = toList(query.stone);
  const color = toList(query.color);
  const shape = toList(query.shape);
  const gender = toList(query.gender);
  const material = toList(query.material || query.metal);
  const mukhi = toList(query.mukhi || query.face);
  const jewelryType = toList(query.jewelryType || query.type || query.form);
  const occasion = toList(query.occasion);
  const planet = toList(query.planet);
  const tags = toList(query.tag || query.tags);
  const origin = toList(query.origin);

  const minPrice = toNumber(query.minPrice ?? query.priceMin ?? query["filter.v.price.gte"], null);
  const maxPrice = toNumber(query.maxPrice ?? query.priceMax ?? query["filter.v.price.lte"], null);
  const minCarat = toNumber(query.minCarat ?? query.caratMin, null);
  const maxCarat = toNumber(query.maxCarat ?? query.caratMax, null);
  const minRatti = toNumber(query.minRatti ?? query.rattiMin, null);
  const maxRatti = toNumber(query.maxRatti ?? query.rattiMax, null);

  const inStock =
    query.inStock === "true" || query.availability === "in_stock"
      ? true
      : query.inStock === "false" || query.availability === "out_of_stock"
        ? false
        : null;

  const onSale = query.onSale === "true" || query.sale === "true" ? true : null;
  const featured = query.featured === "true" ? true : null;
  const bestSeller = query.bestSeller === "true" || query.best_selling === "true" ? true : null;
  const isNewArrival = query.isNewArrival === "true" || query.isNew === "true" || query.new === "true" ? true : null;

  const q = String(query.q || query.search || "").trim();
  const collection = String(query.collection || "").trim().toLowerCase();
  const sort = String(query.sort || "featured").trim();
  const page = Math.max(toNumber(query.page, 1) || 1, 1);
  const limit = Math.min(Math.max(toNumber(query.limit, 24) || 24, 1), 100);
  const includeFacets = query.includeFacets === "true" || query.facets === "true";

  return {
    categories,
    intentions,
    zodiac,
    stone,
    color,
    shape,
    gender,
    material,
    mukhi,
    jewelryType,
    occasion,
    planet,
    tags,
    origin,
    minPrice,
    maxPrice,
    minCarat,
    maxCarat,
    minRatti,
    maxRatti,
    inStock,
    onSale,
    featured,
    bestSeller,
    isNewArrival,
    q,
    collection,
    sort: SORT_OPTIONS[sort] ? sort : "featured",
    page,
    limit,
    includeFacets,
  };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function regexAny(values) {
  if (!values.length) return null;
  return new RegExp(`^(${values.map(escapeRegex).join("|")})$`, "i");
}

function containsAny(values) {
  if (!values.length) return null;
  return new RegExp(values.map(escapeRegex).join("|"), "i");
}

/**
 * Base Mongo match before computed price/stock fields.
 * Price/stock filters are applied after $addFields.
 */
function buildBaseMatch(params, { ignoreKeys = [] } = {}) {
  const ignore = new Set(ignoreKeys);
  const filter = { status: "listed" };
  const and = [];

  if (!ignore.has("categories") && params.categories.length === 1) {
    filter.category = params.categories[0];
  } else if (!ignore.has("categories") && params.categories.length > 1) {
    filter.category = { $in: params.categories };
  }

  if (!ignore.has("intentions") && params.intentions.length) {
    filter.intentions = { $in: params.intentions };
  }

  if (!ignore.has("featured") && params.featured) filter.isFeatured = true;
  if (!ignore.has("bestSeller") && params.bestSeller) filter.isBestSeller = true;
  if (!ignore.has("isNewArrival") && params.isNewArrival) filter.isNewArrival = true;

  const attrMap = [
    ["stone", "attributes.stone", !ignore.has("stone") ? params.stone : []],
    ["color", "attributes.color", !ignore.has("color") ? params.color : []],
    ["shape", "attributes.shape", !ignore.has("shape") ? params.shape : []],
    ["gender", "attributes.gender", !ignore.has("gender") ? params.gender : []],
    ["occasion", "attributes.occasion", !ignore.has("occasion") ? params.occasion : []],
    ["planet", "attributes.planet", !ignore.has("planet") ? params.planet : []],
    ["jewelryType", "attributes.jewelryType", !ignore.has("jewelryType") ? params.jewelryType : []],
  ];

  // Zodiac: match the zodiac attribute OR the sign name in the title ("Aries Zodiac Sign Bracelet"),
  // so zodiac bracelets are found even when the attribute was not filled in.
  if (!ignore.has("zodiac") && params.zodiac.length) {
    const attrRx = containsAny(params.zodiac);
    const titleRx = new RegExp(`\\b(${params.zodiac.map(escapeRegex).join("|")})\\b`, "i");
    and.push({ $or: [{ "attributes.zodiac": attrRx }, { title: titleRx }] });
  }

  // Origin (e.g. Indonesian / Nepali): match the origin attribute OR the product title,
  // because many products carry the origin only in their name.
  if (!ignore.has("origin") && params.origin.length) {
    const rx = containsAny(params.origin);
    and.push({ $or: [{ "attributes.origin": rx }, { title: rx }] });
  }

  for (const [, path, values] of attrMap) {
    const rx = containsAny(values);
    if (rx) filter[path] = rx;
  }

  if (!ignore.has("material") && params.material.length) {
    const rx = containsAny(params.material);
    and.push({
      $or: [{ "attributes.material": rx }, { "variants.material": rx }],
    });
  }

  if (!ignore.has("mukhi") && params.mukhi.length) {
    const rx = containsAny(params.mukhi);
    and.push({
      $or: [{ "attributes.mukhi": rx }, { "attributes.face": rx }, { "variants.mukhi": rx }],
    });
  }

  if (!ignore.has("tags") && params.tags.length) {
    filter.tags = { $in: params.tags.map((t) => new RegExp(`^${escapeRegex(t)}$`, "i")) };
  }

  if (!ignore.has("q") && params.q) {
    const searchClause = buildSearchClause(params.q);
    if (searchClause) and.push(searchClause);
  }

  if (and.length) filter.$and = and;
  return filter;
}

const effectiveFieldsStage = {
  $addFields: {
    activeVariants: {
      $filter: {
        input: { $ifNull: ["$variants", []] },
        as: "v",
        cond: { $ne: ["$$v.isActive", false] },
      },
    },
  },
};

const effectivePriceStockStage = {
  $addFields: {
    effectiveSalePrice: {
      $cond: [
        { $gt: [{ $size: "$activeVariants" }, 0] },
        { $min: "$activeVariants.salePrice" },
        { $ifNull: ["$salePrice", 0] },
      ],
    },
    effectiveMrp: {
      $cond: [
        { $gt: [{ $size: "$activeVariants" }, 0] },
        { $min: "$activeVariants.mrp" },
        { $ifNull: ["$mrp", 0] },
      ],
    },
    effectiveStock: {
      $cond: [
        { $gt: [{ $size: "$activeVariants" }, 0] },
        { $sum: "$activeVariants.quantity" },
        { $ifNull: ["$quantity", 0] },
      ],
    },
  },
};

const discountStage = {
  $addFields: {
    effectiveDiscountPercent: {
      $cond: [
        {
          $and: [
            { $gt: ["$effectiveMrp", 0] },
            { $lt: ["$effectiveSalePrice", "$effectiveMrp"] },
          ],
        },
        {
          $round: [
            {
              $multiply: [
                {
                  $divide: [
                    { $subtract: ["$effectiveMrp", "$effectiveSalePrice"] },
                    "$effectiveMrp",
                  ],
                },
                100,
              ],
            },
          ],
        },
        0,
      ],
    },
  },
};

function buildPostMatch(params, { ignoreKeys = [] } = {}) {
  const ignore = new Set(ignoreKeys);
  const match = {};

  if (!ignore.has("minPrice") && params.minPrice != null) {
    match.effectiveSalePrice = { ...(match.effectiveSalePrice || {}), $gte: params.minPrice };
  }
  if (!ignore.has("maxPrice") && params.maxPrice != null) {
    match.effectiveSalePrice = { ...(match.effectiveSalePrice || {}), $lte: params.maxPrice };
  }
  if (!ignore.has("inStock") && params.inStock === true) {
    match.effectiveStock = { $gt: 0 };
  }
  if (!ignore.has("inStock") && params.inStock === false) {
    match.effectiveStock = { $lte: 0 };
  }
  if (!ignore.has("onSale") && params.onSale) {
    match.effectiveDiscountPercent = { $gt: 0 };
  }
  if (!ignore.has("minCarat") && params.minCarat != null) {
    match.weightCarat = { ...(match.weightCarat || {}), $gte: params.minCarat };
  }
  if (!ignore.has("maxCarat") && params.maxCarat != null) {
    match.weightCarat = { ...(match.weightCarat || {}), $lte: params.maxCarat };
  }
  if (!ignore.has("minRatti") && params.minRatti != null) {
    match.weightRatti = { ...(match.weightRatti || {}), $gte: params.minRatti };
  }
  if (!ignore.has("maxRatti") && params.maxRatti != null) {
    match.weightRatti = { ...(match.weightRatti || {}), $lte: params.maxRatti };
  }

  return Object.keys(match).length ? match : null;
}

function catalogPipeline(params, { ignoreKeys = [], forFacets = false } = {}) {
  const pipeline = [
    { $match: buildBaseMatch(params, { ignoreKeys }) },
    effectiveFieldsStage,
    effectivePriceStockStage,
    discountStage,
  ];

  const post = buildPostMatch(params, { ignoreKeys });
  if (post) pipeline.push({ $match: post });

  if (!forFacets) {
    pipeline.push({ $sort: SORT_OPTIONS[params.sort] || SORT_OPTIONS.featured });
    pipeline.push({
      $facet: {
        items: [
          { $skip: (params.page - 1) * params.limit },
          { $limit: params.limit },
          {
            // Card fields only — drop description/faqs/seo/full image galleries
            $project: {
              title: 1,
              slug: 1,
              sku: 1,
              status: 1,
              category: 1,
              intentions: 1,
              tags: 1,
              mrp: 1,
              salePrice: 1,
              discountPercent: 1,
              effectiveMrp: 1,
              effectiveSalePrice: 1,
              effectiveDiscountPercent: 1,
              effectiveStock: 1,
              totalStock: 1,
              quantity: 1,
              isFeatured: 1,
              isBestSeller: 1,
              isNewArrival: 1,
              ratingAvg: 1,
              ratingCount: 1,
              hoverDetails: 1,
              attributes: 1,
              images: 1,
              variants: 1,
              createdAt: 1,
            },
          },
        ],
        totalCount: [{ $count: "count" }],
        priceStats: [
          {
            $group: {
              _id: null,
              minPrice: { $min: "$effectiveSalePrice" },
              maxPrice: { $max: "$effectiveSalePrice" },
            },
          },
        ],
      },
    });
  }

  return pipeline;
}

async function queryCatalog(query) {
  const params = parseCatalogQuery(query);
  const pipeline = catalogPipeline(params);
  const [result] = await Product.aggregate(pipeline);
  const { slimCardProducts } = require("./slimProduct");
  const items = slimCardProducts(result?.items || []);
  const total = result?.totalCount?.[0]?.count || 0;
  const priceStats = result?.priceStats?.[0] || { minPrice: 0, maxPrice: 0 };

  return {
    params,
    items,
    pagination: {
      total,
      page: params.page,
      limit: params.limit,
      pages: Math.ceil(total / params.limit) || 1,
    },
    priceStats: {
      minPrice: priceStats.minPrice ?? 0,
      maxPrice: priceStats.maxPrice ?? 0,
    },
  };
}

function facetGroup(field, label) {
  return [
    {
      $group: {
        _id: `$${field}`,
        count: { $sum: 1 },
      },
    },
    { $match: { _id: { $nin: [null, ""] } } },
    { $sort: { count: -1, _id: 1 } },
    {
      $project: {
        _id: 0,
        value: "$_id",
        label: { $toString: "$_id" },
        count: 1,
      },
    },
  ];
}

function attachEffectivePricing(product) {
  const active = Array.isArray(product.variants)
    ? product.variants.filter((v) => v && v.isActive !== false)
    : [];
  const effectiveSalePrice = active.length
    ? Math.min(...active.map((v) => Number(v.salePrice) || 0))
    : Number(product.salePrice) || 0;
  const effectiveMrp = active.length
    ? Math.min(...active.map((v) => Number(v.mrp) || 0))
    : Number(product.mrp) || 0;
  const effectiveStock = active.length
    ? active.reduce((sum, v) => sum + (Number(v.quantity) || 0), 0)
    : Number(product.quantity) || 0;
  const effectiveDiscountPercent =
    effectiveMrp > 0 && effectiveSalePrice < effectiveMrp
      ? Math.round(((effectiveMrp - effectiveSalePrice) / effectiveMrp) * 100)
      : 0;
  // Shallow copy — never mutate the in-memory fileDb cache
  return {
    ...product,
    effectiveSalePrice,
    effectiveMrp,
    effectiveStock,
    effectiveDiscountPercent,
  };
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value == null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return "";
}

function materialOf(product) {
  const fromVariants = Array.isArray(product.variants)
    ? product.variants.map((v) => v?.material).find((m) => m && String(m).trim())
    : "";
  return firstNonEmpty(product.attributes?.material, fromVariants);
}

function mukhiOf(product) {
  const fromVariants = Array.isArray(product.variants)
    ? product.variants.map((v) => v?.mukhi).find((m) => m && String(m).trim())
    : "";
  return firstNonEmpty(product.attributes?.mukhi, product.attributes?.face, fromVariants);
}

function bumpFacet(map, value) {
  if (value == null || value === "") return;
  const key = String(value);
  const prev = map.get(key);
  if (prev) prev.count += 1;
  else map.set(key, { value: key, label: key, count: 1 });
}

function facetList(map) {
  return [...map.values()].sort(
    (a, b) => b.count - a.count || String(a.value).localeCompare(String(b.value)),
  );
}

/**
 * Single-pass facets for the file DB.
 * Old path ran ~18 full aggregations (each deep-cloned every product) — very slow on category pages.
 */
async function queryFacets(query) {
  const params = parseCatalogQuery(query);
  const { peekCollection } = require("./fileDb/collectionStore");
  const { matches } = require("./fileDb/match");

  const enriched = (await peekCollection("products"))
    .filter((p) => p && p.status === "listed")
    .map(attachEffectivePricing);

  function filtered(ignoreKeys = []) {
    const base = buildBaseMatch(params, { ignoreKeys });
    const post = buildPostMatch(params, { ignoreKeys });
    return enriched.filter((doc) => {
      if (!matches(doc, base)) return false;
      if (post && !matches(doc, post)) return false;
      return true;
    });
  }

  function groupFacet(ignoreKey, getter) {
    const map = new Map();
    for (const doc of filtered([ignoreKey])) {
      const raw = getter(doc);
      if (Array.isArray(raw)) raw.forEach((v) => bumpFacet(map, v));
      else bumpFacet(map, raw);
    }
    return facetList(map);
  }

  const categories = groupFacet("categories", (d) => d.category);
  const intentions = groupFacet("intentions", (d) => d.intentions);
  const stones = groupFacet("stone", (d) => d.attributes?.stone);
  const colors = groupFacet("color", (d) => d.attributes?.color);
  const shapes = groupFacet("shape", (d) => d.attributes?.shape);
  const genders = groupFacet("gender", (d) => d.attributes?.gender);
  const materials = groupFacet("material", materialOf);
  const mukhis = groupFacet("mukhi", mukhiOf);
  const jewelryTypes = groupFacet("jewelryType", (d) => d.attributes?.jewelryType);
  const zodiacs = groupFacet("zodiac", (d) => d.attributes?.zodiac);
  const occasions = groupFacet("occasion", (d) => d.attributes?.occasion);
  const planets = groupFacet("planet", (d) => d.attributes?.planet);
  const tags = groupFacet("tags", (d) => d.tags);
  const origins = groupFacet("origin", (d) => d.attributes?.origin);

  const availabilityMap = new Map();
  for (const doc of filtered(["inStock"])) {
    const value = doc.effectiveStock > 0 ? "in_stock" : "out_of_stock";
    const label = value === "in_stock" ? "In stock" : "Out of stock";
    const prev = availabilityMap.get(value);
    if (prev) prev.count += 1;
    else availabilityMap.set(value, { value, label, count: 1 });
  }
  const availability = facetList(availabilityMap);

  const priceDocs = filtered(["minPrice", "maxPrice"]);
  let minPrice = 0;
  let maxPrice = 0;
  if (priceDocs.length) {
    minPrice = Math.min(...priceDocs.map((d) => Number(d.effectiveSalePrice) || 0));
    maxPrice = Math.max(...priceDocs.map((d) => Number(d.effectiveSalePrice) || 0));
  }

  const weightDocs = filtered(["minCarat", "maxCarat", "minRatti", "maxRatti"]);
  let minCarat = null;
  let maxCarat = null;
  let minRatti = null;
  let maxRatti = null;
  for (const doc of weightDocs) {
    if (doc.weightCarat != null && doc.weightCarat !== "") {
      const n = Number(doc.weightCarat);
      if (Number.isFinite(n)) {
        minCarat = minCarat == null ? n : Math.min(minCarat, n);
        maxCarat = maxCarat == null ? n : Math.max(maxCarat, n);
      }
    }
    if (doc.weightRatti != null && doc.weightRatti !== "") {
      const n = Number(doc.weightRatti);
      if (Number.isFinite(n)) {
        minRatti = minRatti == null ? n : Math.min(minRatti, n);
        maxRatti = maxRatti == null ? n : Math.max(maxRatti, n);
      }
    }
  }

  return {
    params,
    facets: {
      category: categories,
      intention: intentions,
      stone: stones,
      color: colors,
      shape: shapes,
      gender: genders,
      material: materials,
      mukhi: mukhis,
      jewelryType: jewelryTypes,
      zodiac: zodiacs,
      occasion: occasions,
      planet: planets,
      availability,
      tags,
      origin: origins,
      price: {
        min: minPrice ?? 0,
        max: maxPrice ?? 0,
      },
      weightCarat: {
        min: minCarat,
        max: maxCarat,
      },
      weightRatti: {
        min: minRatti,
        max: maxRatti,
      },
    },
    sortOptions: sortOptionList([
      "featured",
      "best_selling",
      "newest",
      "oldest",
      "price_asc",
      "price_desc",
    ]),
  };
}

async function suggestSearch(q, limit = 8) {
  const term = String(q || "").trim();
  if (!term) return [];

  const searchClause = buildSearchClause(term);
  if (!searchClause) return [];
  const products = await Product.find({
    status: "listed",
    ...searchClause,
  })
    .select("title slug sku salePrice mrp images category intentions")
    .limit(Math.min(Math.max(Number(limit) || 8, 1), 20))
    .lean();

  return products.map((p) => ({
    type: "product",
    id: p._id,
    title: p.title,
    slug: p.slug,
    sku: p.sku || "",
    category: p.category,
    salePrice: p.salePrice,
    mrp: p.mrp,
    image: p.images?.find((i) => i.isPrimary)?.url || p.images?.[0]?.url || "",
  }));
}

async function relatedProducts(product, limit = 8) {
  if (!product) return [];
  const filter = {
    status: "listed",
    _id: { $ne: product._id },
    $or: [{ category: product.category }],
  };
  if (product.intentions?.length) {
    filter.$or.push({ intentions: { $in: product.intentions } });
  }
  if (product.attributes?.stone) {
    filter.$or.push({ "attributes.stone": new RegExp(escapeRegex(product.attributes.stone), "i") });
  }

  const { slimCardProducts } = require("./slimProduct");
  const rows = await Product.find(filter)
    .select(
      "title slug sku status category intentions tags mrp salePrice discountPercent quantity totalStock isFeatured isBestSeller isNewArrival ratingAvg ratingCount hoverDetails attributes images variants",
    )
    .sort({ isFeatured: -1, isBestSeller: -1, createdAt: -1 })
    .limit(Math.min(Math.max(Number(limit) || 8, 1), 24))
    .lean();
  return slimCardProducts(rows);
}

async function boughtTogetherProducts(product, limit = 4) {
  if (!product) return [];
  const ids = (product.boughtTogetherProductIds || [])
    .map((id) => String(id || "").trim())
    .filter(Boolean)
    .slice(0, Math.min(Math.max(Number(limit) || 4, 1), 8));
  if (!ids.length) return [];

  const { slimCardProducts } = require("./slimProduct");
  const rows = await Product.find({
    status: "listed",
    _id: { $in: ids, $nin: [product._id].filter(Boolean) },
  })
    .select(
      "title slug sku status category intentions tags mrp salePrice discountPercent quantity totalStock isFeatured isBestSeller isNewArrival ratingAvg ratingCount hoverDetails attributes images variants",
    )
    .lean();

  const byId = new Map(rows.map((row) => [String(row._id), row]));
  const ordered = ids.map((id) => byId.get(String(id))).filter(Boolean);
  return slimCardProducts(ordered);
}

/* ------------------------------------------------------------------ */
/* Header navigation (desktop dropdowns + mobile accordion)            */
/* Every item below links to a product page (PDP) via its slug.        */
/* Links whose product is not currently listed are dropped.            */
/* ------------------------------------------------------------------ */

const MENU_CRYSTAL_BRACELETS = [
  ["Pyrite Crystal Bracelet", "pyrite-crystal-bracelet"],
  ["Citrine Crystal Bracelet", "natural-citrine-crystal-bracelet-for-wealth-prosperity"],
  ["Aventurine Crystal Bracelet", "green-aventurine-crystal-bracelet-for-luck-and-abundance"],
  ["Amethyst Crystal Bracelet", "amethyst-crystal-bracelet-for-peace-spirituality"],
  ["Rose Quartz Crystal Bracelet", "rose-quartz-crystal-bracelet"],
  ["Black Tourmaline Crystal Bracelet", "black-tourmaline-crystal-bracelet-protection-grounding"],
  ["Turquoise Crystal Bracelet", "turquoise-crystal-bracelet-for-emotional-balance-focus"],
  ["Dhan Yog Crystal Bracelet", "dhan-yog-crystal-bracelet-for-abundance-positive-energy"],
  ["Labradorite Crystal Bracelet", "labradorite-crystal-bracelet-for-protection-intuition"],
  ["Sodalite Crystal Bracelet", "sodalite-crystal-bracelet-for-clarity-communication"],
  ["Black Obsidian Crystal Bracelet", "black-obsidian-crystal-bracelet-for-protection-grounding"],
  ["Karungali Crystal Bracelet", "karungali-crystal-bracelet-for-protection-grounding"],
  ["Clear Quartz Crystal Bracelet", "clear-quartz-crystal-bracelet-clarity-positive-energy"],
];

const MENU_ZODIAC = [
  ["Aries", "aries-zodiac-sign-bracelet-for-courage-confidence"],
  ["Gemini", "gemini-zodiac-sign-bracelet-for-clarity-focus"],
  ["Taurus", "taurus-zodiac-sign-bracelet-for-love-abundance"],
  ["Cancer", "cancer-zodiac-sign-bracelet-for-calm-emotional-balance"],
  ["Leo", "leo-zodiac-sign-bracelet-for-confidence-abundance"],
  ["Virgo", "virgo-zodiac-sign-bracelet-for-grounding-clarity"],
  ["Libra", "libra-zodiac-sign-bracelet-for-love-harmony"],
  ["Scorpio", "scorpio-zodiac-sign-bracelet-for-protection-intuition"],
  ["Sagittarius", "sagittarius-zodiac"],
  ["Capricorn", "capricorn-zodiac-sign-bracelet-for-ambition-grounding"],
  ["Aquarius", "aquarius-zodiac-sign-bracelet-for-vision-innovation"],
  ["Pisces", "pisces-zodiac-sign-bracelet-for-intuition-emotional-healing"],
];

const MENU_INDONESIAN_RUDRAKSHA = [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((n) => [
  `${n} Mukhi`,
  {
    1: "1-mukhi-indonesian-rudraksha-for-spiritual-growth-focus",
    2: "2-mukhi-indonesian-rudraksha-for-harmony-relationships",
    3: "3-mukhi-indonesian-rudraksha-for-courage-transformation",
    4: "4-mukhi-indonesian-rudraksha-for-wisdom-knowledge",
    6: "6-mukhi-indonesian-rudraksha-for-confidence-willpower",
    7: "7-mukhi-indonesian-rudraksha-for-prosperity-abundance",
    8: "8-mukhi-indonesian-rudraksha-success-obstacle-removal",
    9: "9-mukhi-indonesian-rudraksha-for-strength-fearlessness",
    10: "10-mukhi-indonesian-rudraksha-for-protection-peace",
    11: "11-mukhi-indonesian-rudraksha-courage-spiritual-growth",
    12: "12-mukhi-indonesian-rudraksha-for-leadership-confidence",
    13: "13-mukhi-indonesian-rudraksha-for-charisma-desires",
    14: "14-mukhi-indonesian-rudraksha-for-intuition-protection",
  }[n],
]);

const MENU_NEPALI_RUDRAKSHA = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((n) => [
  `${n} Mukhi`,
  {
    4: "4-mukhi-nepali-rudraksha-for-wisdom-knowledge",
    5: "5-mukhi-nepali-rudraksha-for-peace-well-being",
    6: "6-mukhi-nepali-rudraksha-for-confidence-willpower",
    7: "7-mukhi-nepali-rudraksha-for-wealth-good-fortune",
    8: "8-mukhi-nepali-rudraksha-for-success-obstacle-removal",
    9: "9-mukhi-nepali-rudraksha-for-strength-fearlessness",
    10: "10-mukhi-nepali-rudraksha-for-protection-peace",
    11: "11-mukhi-nepali-rudraksha-for-courage-spiritual-growth",
    12: "12-mukhi-nepali-rudraksha-for-leadership-confidence",
    13: "13-mukhi-nepali-rudraksha-for-charisma-abundance",
  }[n],
]);

const MENU_RUDRAKSHA_ACCESSORIES = [
  ["Clear Quartz & Rudraksha Bracelet", "clear-quartz-rudraksha-bracelet-for-spiritual-growth"],
  ["Rudraksha & Karungali Bracelet", "rudraksha-karungali-bracelet-for-positive-energy"],
  ["5 Mukhi Rudraksha Bracelet", "5-mukhi-rudraksha-bracelet-for-peace-balance"],
  ["7 Mukhi Rudraksha Bracelet", "7-mukhi-rudraksha-bracelet-for-prosperity-abundance"],
  ["Rudraksha & Karungali Mala", "rudraksha-karungali-capping-mala-for-spiritual-strength"],
];

const MENU_ANKLETS = [
  ["Pyrite Crystal Anklet", "natural-pyrite-crystal-anklet-for-wealth-prosperity"],
  ["Citrine Dhan Yog Crystal Anklet", "natural-citrine-dhanyog-anklet-for-abundance-energy"],
];

const MENU_TUMBLES = [
  ["Amazonite Tumbles", "amazonite-tumbles-100g-for-courage-emotional-balance"],
  ["Amethyst Tumbles", "amethyst-tumbles-100g-for-calm-intuition"],
  ["Black Obsidian Tumbles", "black-obsidian-tumbles-100g-for-protection-grounding"],
  ["Black Tourmaline Tumbles", "black-tourmaline-tumbles-100g-for-protection-stability"],
  ["Clear Quartz Tumbles", "clear-quartz-tumbles-100g-for-clarity-positive-energy"],
  ["Fluorite Tumbles", "fluorite-tumbles-100g-for-focus-mental-clarity"],
  ["Green Aventurine Tumbles", "green-aventurine-tumbles-100g-for-luck-prosperity"],
  ["Pyrite Tumbles", "pyrite-tumbles-100g-for-wealth-abundance"],
  ["Sulemani Hakik Tumbles", "sulemani-hakik-tumbles-100g-for-protection-grounding"],
  ["Tiger Eye Tumbles", "tiger-eye-tumbles-100g-for-courage-confidence"],
];

const MENU_TREES = [
  ["Rose Quartz Crystal Tree", "rose-quartz-crystal-tree-300-chips-love-relationship"],
  ["Red Jasper Crystal Tree", "red-jasper-crystal-tree-300-chips-strength-grounding"],
  ["Green Jade Crystal Tree", "green-jade-crystal-tree-300-chips-for-luck-prosperity"],
  ["Seven Chakra Crystal Tree", "seven-chakra-crystal-tree-100-chips-for-positive-energy"],
];

const MENU_PYRAMIDS = [
  ["Citrine Pyramid", "citrine-pyramid-for-abundance-success"],
  ["Clear Quartz Pyramid", "clear-quartz-pyramid-for-clarity-positive-energy"],
  ["Money Wealth Pyramid", "money-wealth-pyramid-for-wealth-prosperity"],
  ["Black Tourmaline Pyramid", "black-tourmaline-pyramid-for-protection-grounding"],
  ["Lapis Lazuli Pyramid", "lapis-lazuli-pyramid-for-wisdom-self-expression"],
  ["Tiger Eye Pyramid", "tiger-eye-pyramid-for-courage-confidence"],
];

const MENU_MALA = [
  ["Clear Quartz Mala", "clear-quartz-diamond-cut-mala-108-beads-for-spirituality"],
  ["Karungali Mala", "original-karungali-mala-8mm-for-protection-grounding"],
  ["Rudraksha & Karungali Mala", "rudraksha-karungali-capping-mala-for-spiritual-strength"],
];

const MENU_PHOTO_FRAMES = [
  ["7 Horse Pyrite Photo Frame", "7-horse-pyrite-photo-frame-normal-success-abundance"],
  ["Shree Yantra Pyrite Photo Frame", "shree-yantra-pyrite-photo-frame-normal-for-prosperity"],
  ["Shop Photo Frame Combo", "vyapar-vriddhi-pyrite-frame-normal-7-horses-frame-combo"],
];

// Collection pages used by the dropdown headings
const MENU_HREF = {
  crystals: "/crystal-bracelets",
  // all 12 zodiac bracelets (matches the zodiac attribute of each product)
  zodiac: `/crystal-bracelets?zodiac=${ZODIAC_SIGNS.map(encodeURIComponent).join(",")}`,
  indonesian: "/rudraksha?origin=Indonesian",
  nepali: "/rudraksha?origin=Nepali",
  accessories: "/crystal-bracelets?q=rudraksha",
};

let listedSlugCache = { at: 0, slugs: null };

async function getListedSlugs() {
  const now = Date.now();
  if (listedSlugCache.slugs && now - listedSlugCache.at < 60 * 1000) {
    return listedSlugCache.slugs;
  }
  try {
    const rows = await Product.find({ status: "listed" }).select("slug").lean();
    listedSlugCache = { at: now, slugs: new Set(rows.map((r) => String(r.slug || ""))) };
  } catch (_err) {
    listedSlugCache = { at: now, slugs: null };
  }
  return listedSlugCache.slugs;
}

async function buildMegaMenu() {
  const listed = await getListedSlugs();

  /** [label, slug][] -> product (PDP) links; unlisted products are skipped. */
  const pdp = (pairs) =>
    pairs
      .filter(([, slug]) => !listed || listed.has(slug))
      .map(([label, slug]) => ({ label, href: `/product/${slug}` }));

  const col = (title, href, pairs) => ({ title, ...(href ? { href } : {}), links: pdp(pairs) });
  const single = (id, label, href, pairs) => ({
    id,
    label,
    href,
    columns: [col("", "", pairs)],
  });

  const subheading = (label, href) => ({ label, href, kind: "subheading" });
  const collectionLink = (label, href) => ({ label, href });

  return {
    primary: [
      {
        id: "crystal-bracelets",
        label: "Crystal Bracelets",
        href: "/crystal-bracelets",
        columns: [
          col("Shop by Crystals", MENU_HREF.crystals, MENU_CRYSTAL_BRACELETS),
          col("Shop by Zodiac Sign", MENU_HREF.zodiac, MENU_ZODIAC),
        ],
      },
      {
        id: "rudraksha",
        label: "Rudraksha",
        href: "/rudraksha",
        columns: [
          col("Shop Indonesian Rudraksha", MENU_HREF.indonesian, MENU_INDONESIAN_RUDRAKSHA),
          col("Shop Nepali Rudraksha", MENU_HREF.nepali, MENU_NEPALI_RUDRAKSHA),
          col("Shop Rudraksha Accessories", MENU_HREF.accessories, MENU_RUDRAKSHA_ACCESSORIES),
        ],
      },
      single("crystal-anklets", "Crystal Anklets", "/crystal-anklets", MENU_ANKLETS),
      single("tumbles", "Tumbles", "/tumbles", MENU_TUMBLES),
      single("crystal-trees", "Crystal Trees", "/crystal-trees", MENU_TREES),
      single("pyramids", "Pyramids", "/pyramids", MENU_PYRAMIDS),
      single("mala", "Mala", "/mala", MENU_MALA),
      single("photo-frames", "Photo Frames", "/photo-frames", MENU_PHOTO_FRAMES),
      {
        id: "shop-all",
        label: "Shop All",
        href: "/shop",
        layout: "mega",
        columns: [
          {
            title: "Crystal Bracelets",
            href: "/crystal-bracelets",
            links: [
              subheading("Shop by Crystals", MENU_HREF.crystals),
              ...pdp(MENU_CRYSTAL_BRACELETS),
              subheading("Shop by Zodiac Sign", MENU_HREF.zodiac),
            ],
          },
          {
            title: "Rudraksha",
            href: "/rudraksha",
            links: [
              collectionLink("Shop Indonesian Rudraksha", MENU_HREF.indonesian),
              collectionLink("Shop Nepali Rudraksha", MENU_HREF.nepali),
              collectionLink("Shop Rudraksha Accessories", MENU_HREF.accessories),
            ],
          },
          col("Crystal Anklets", "/crystal-anklets", MENU_ANKLETS),
          col("Tumbles", "/tumbles", MENU_TUMBLES),
          col("Crystal Trees", "/crystal-trees", MENU_TREES),
          col("Pyramids", "/pyramids", MENU_PYRAMIDS),
          col("Mala", "/mala", MENU_MALA),
          col("Photo Frames", "/photo-frames", MENU_PHOTO_FRAMES),
        ],
      },
    ],
    utility: [
      { label: "Track Order", href: "/track-order" },
      { label: "Contact", href: "/contact" },
      { label: "Consultation", href: "/contact" },
    ],
  };
}

module.exports = {
  CATEGORIES,
  INTENTIONS,
  INTENTION_BY_LOWER,
  ZODIAC_SIGNS,
  SORT_OPTIONS,
  SORT_LABELS,
  sortOptionList,
  intentionHref,
  resolveIntention,
  parseCatalogQuery,
  queryCatalog,
  queryFacets,
  suggestSearch,
  relatedProducts,
  boughtTogetherProducts,
  buildMegaMenu,
};
