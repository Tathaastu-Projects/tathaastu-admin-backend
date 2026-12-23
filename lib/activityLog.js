const AdminActivity = require("../models/AdminActivity");

const MAX_LOGS = 2000;
const TEXT_LIMIT = 800;

const TEXT_FIELDS = [
  ["slug", "Slug"],
  ["title", "Title"],
  ["sku", "SKU"],
  ["shortDescription", "Short description"],
  ["description", "Description"],
  ["category", "Category"],
  ["status", "Status"],
];

const MONEY_FIELDS = [
  ["mrp", "MRP"],
  ["salePrice", "Sale price"],
];

const NUMBER_FIELDS = [["quantity", "Quantity"]];

const SECTION_LABELS = {
  whyToWear: "Why to Wear",
  howToWear: "How to Wear",
  dharanVidhi: "Dharan Karne ki Vidhi",
  whyToUse: "Why to use?",
  howToUse: "How to use?",
  sthapitVidhi: "Sthapit Karne Ki Vidhi",
  shippingReturnPolicy: "Shipping & Return Policy",
  shopByRashi: "Shop by Rashi",
  keyBenefits: "Key Benefits",
  bestDayToWear: "Best Day to Wear",
  productSpecification: "Product Specification",
  careInstructions: "Care Instructions",
  packaging: "Packaging",
  returnExchange: "Return & Exchange",
};

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return `₹${n.toLocaleString("en-IN")}`;
}

function plain(value) {
  if (value == null) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function clip(value) {
  const text = String(value || "");
  if (text.length <= TEXT_LIMIT) return text;
  return `${text.slice(0, TEXT_LIMIT)}…`;
}

function pushChange(list, field, from, to) {
  const oldText = from == null || from === "" ? "—" : clip(from);
  const newText = to == null || to === "" ? "—" : clip(to);
  if (oldText === newText) return;
  list.push({ field, from: oldText, to: newText });
}

function snapshotProduct(doc) {
  if (!doc) return null;
  const sections = doc.contentSections && typeof doc.contentSections === "object" ? doc.contentSections : {};
  return {
    slug: doc.slug || "",
    title: doc.title || "",
    sku: doc.sku || "",
    shortDescription: doc.shortDescription || "",
    description: doc.description || "",
    category: doc.category || "",
    mrp: doc.mrp,
    salePrice: doc.salePrice,
    quantity: doc.quantity,
    status: doc.status || "",
    contentSections: { ...sections },
    seo: {
      metaTitle: doc.seo?.metaTitle || "",
      metaDescription: doc.seo?.metaDescription || "",
    },
    variants: Array.isArray(doc.variants)
      ? doc.variants.map((item) => ({
          label: item.label || "",
          mrp: item.mrp,
          salePrice: item.salePrice,
          quantity: item.quantity,
        }))
      : [],
  };
}

function productChanges(before, body, method) {
  const incoming = body && typeof body === "object" ? body : {};
  const isDelete = method === "DELETE";
  const slug = String((isDelete ? before?.slug : incoming.slug || before?.slug) || "").trim();
  const changes = [];

  for (const [key, label] of TEXT_FIELDS) {
    if (key === "slug") {
      const previous = plain(before?.slug);
      const nextSlug = plain(incoming.slug);
      if (isDelete || !previous || previous === nextSlug) continue;
    }
    if (!isDelete && !Object.prototype.hasOwnProperty.call(incoming, key)) continue;
    const from = plain(before?.[key]);
    const to = isDelete ? "Removed" : plain(incoming[key]);
    if (isDelete && !from) continue;
    pushChange(changes, label, from || "—", to || "—");
  }

  for (const [key, label] of MONEY_FIELDS) {
    if (!isDelete && incoming[key] == null) continue;
    const fromNum = before ? Number(before[key]) : NaN;
    const toNum = Number(incoming[key]);
    if (!isDelete && Number.isFinite(fromNum) && Number.isFinite(toNum) && fromNum === toNum) continue;
    if (isDelete && !Number.isFinite(fromNum)) continue;
    pushChange(changes, label, Number.isFinite(fromNum) ? money(fromNum) : "—", isDelete ? "Removed" : money(toNum));
  }

  for (const [key, label] of NUMBER_FIELDS) {
    if (!isDelete && incoming[key] == null) continue;
    const fromNum = before ? Number(before[key]) : NaN;
    const toNum = Number(incoming[key]);
    if (!isDelete && fromNum === toNum) continue;
    if (isDelete && !Number.isFinite(fromNum)) continue;
    pushChange(
      changes,
      label,
      Number.isFinite(fromNum) ? String(fromNum) : "—",
      isDelete ? "Removed" : String(toNum),
    );
  }

  const sections = incoming.contentSections;
  if (isDelete || (sections && typeof sections === "object")) {
    for (const [key, label] of Object.entries(SECTION_LABELS)) {
      if (!isDelete && !Object.prototype.hasOwnProperty.call(sections, key)) continue;
      const from = plain(before?.contentSections?.[key]);
      const to = isDelete ? "Removed" : plain(sections[key]);
      if (isDelete && !from) continue;
      pushChange(changes, label, from || "—", to || "—");
    }
  }

  if (!isDelete && incoming.seo && typeof incoming.seo === "object") {
    pushChange(changes, "Meta title", plain(before?.seo?.metaTitle) || "—", plain(incoming.seo.metaTitle) || "—");
    pushChange(
      changes,
      "Meta description",
      plain(before?.seo?.metaDescription) || "—",
      plain(incoming.seo.metaDescription) || "—",
    );
  }

  if (!isDelete && Array.isArray(incoming.variants)) {
    const previous = new Map((before?.variants || []).map((item) => [String(item.label || ""), item]));
    for (const variant of incoming.variants) {
      const label = String(variant.label || "option").trim() || "option";
      const prev = previous.get(label);
      if (!prev || Number(prev.salePrice) !== Number(variant.salePrice)) {
        pushChange(
          changes,
          `${label} sale price`,
          prev ? money(prev.salePrice) : "—",
          money(variant.salePrice),
        );
      }
      if (!prev || Number(prev.mrp) !== Number(variant.mrp)) {
        pushChange(changes, `${label} MRP`, prev ? money(prev.mrp) : "—", money(variant.mrp));
      }
    }
  }

  const summary = changes.length
    ? `${slug || before?.title || "Product"}: ${changes.map((item) => item.field).slice(0, 8).join(", ")}`
    : `${slug || before?.title || "Product"} saved`;

  return { slug, title: String(incoming.title || before?.title || "").trim(), changes, summary };
}

async function recordActivity(entry) {
  const detail = String(entry.detail || "").replace(/\s+/g, " ").trim().slice(0, 1000);
  const changes = Array.isArray(entry.changes)
    ? entry.changes.slice(0, 40).map((item) => ({
        field: String(item.field || "Field").slice(0, 80),
        from: String(item.from ?? "—").slice(0, TEXT_LIMIT),
        to: String(item.to ?? "—").slice(0, TEXT_LIMIT),
      }))
    : [];
  if (!detail && !changes.length) return;
  await AdminActivity.create({
    actorName: String(entry.actorName || "Unknown").slice(0, 120),
    actorEmail: String(entry.actorEmail || "").slice(0, 180),
    actorRole: String(entry.actorRole || "").slice(0, 40),
    action: String(entry.action || "update").slice(0, 40),
    area: String(entry.area || "Admin").slice(0, 80),
    slug: String(entry.slug || "").slice(0, 180),
    targetTitle: String(entry.targetTitle || "").slice(0, 180),
    detail: detail || entry.slug || "Updated",
    changes,
    method: String(entry.method || "").slice(0, 10),
    path: String(entry.path || "").slice(0, 240),
    statusCode: Number(entry.statusCode) || 0,
  });
  const count = await AdminActivity.countDocuments({});
  if (count <= MAX_LOGS) return;
  const extra = count - MAX_LOGS;
  const oldest = await AdminActivity.find({}).sort({ createdAt: 1 }).limit(extra);
  await Promise.all(oldest.map((row) => AdminActivity.findByIdAndDelete(row._id)));
}

module.exports = { recordActivity, snapshotProduct, productChanges, money };
