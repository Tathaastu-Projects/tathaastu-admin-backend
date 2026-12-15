/**
 * Homepage "Shop By Intention" icons.
 * Managed in Admin → Home Page → Shop by Intention icons.
 */
const INTENTION_ICONS_SLUG = "site-intention-icons";

const INTENTION_ITEMS = [
  {
    id: "peace",
    name: "Peace",
    description: "Calm mind & balance",
    color: "#7BA3A8",
  },
  {
    id: "wealth",
    name: "Wealth",
    description: "Abundance & growth",
    color: "#C6A15B",
  },
  {
    id: "health",
    name: "Health",
    description: "Vitality & healing",
    color: "#6B9B7A",
  },
  {
    id: "protection",
    name: "Protection",
    description: "Shield & strength",
    color: "#8B5E5E",
  },
  {
    id: "relationship",
    name: "Relationship",
    description: "Harmony & love",
    color: "#C97B84",
  },
  {
    id: "success",
    name: "Success",
    description: "Clarity & progress",
    color: "#4F6F8F",
  },
  {
    id: "spirituality",
    name: "Spirituality",
    description: "Devotion & depth",
    color: "#6E5A8A",
  },
];

function intentionById(id) {
  return (
    INTENTION_ITEMS.find((item) => item.id === String(id || "").trim().toLowerCase()) || null
  );
}

function parseIntentionIcons(raw) {
  let saved = {};
  if (raw) {
    try {
      const data = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (Array.isArray(data)) {
        for (const item of data) {
          const id = String(item?.id || "").trim().toLowerCase();
          if (!id) continue;
          saved[id] = String(item?.image || item?.icon || item?.logo || "").trim();
        }
      } else if (data && typeof data === "object") {
        const map = data.icons && typeof data.icons === "object" ? data.icons : data;
        for (const [key, value] of Object.entries(map)) {
          saved[String(key).trim().toLowerCase()] = String(value || "").trim();
        }
      }
    } catch (_error) {
      saved = {};
    }
  }

  return INTENTION_ITEMS.map((item) => {
    const image = saved[item.id] || "";
    return {
      ...item,
      image,
      href: `/intention/${item.id}`,
    };
  });
}

function serializeIntentionIcons(items) {
  const icons = {};
  for (const item of items || []) {
    const id = String(item?.id || "").trim().toLowerCase();
    if (!intentionById(id)) continue;
    const image = String(item?.image || "").trim();
    if (image) icons[id] = image;
  }
  return JSON.stringify({ icons });
}

module.exports = {
  INTENTION_ICONS_SLUG,
  INTENTION_ITEMS,
  intentionById,
  parseIntentionIcons,
  serializeIntentionIcons,
};
