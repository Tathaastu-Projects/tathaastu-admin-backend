/**
 * Sanitize blog article HTML from the admin editor.
 * Allows standard article tags: headings, lists, links, images, and videos.
 */

const ALLOWED_TAGS = new Set([
  "h2",
  "h3",
  "h4",
  "p",
  "br",
  "ul",
  "ol",
  "li",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "a",
  "img",
  "video",
  "source",
  "figure",
  "figcaption",
  "blockquote",
  "span",
  "div",
]);

function stripHtml(value) {
  return String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function excerptFromContent(content, max = 220) {
  const text = stripHtml(content);
  if (text.length <= max) return text;
  return `${text.slice(0, max).replace(/\s+\S*$/, "").trim()}…`;
}

function isSafeUrl(value, { allowRelative = true } = {}) {
  const url = String(value || "").trim();
  if (!url) return false;
  if (allowRelative && (url.startsWith("/") || url.startsWith("#"))) return true;
  return /^(https?:|mailto:)/i.test(url);
}

function sanitizeAttrs(tag, attrText) {
  const attrs = [];
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match;
  while ((match = re.exec(attrText || ""))) {
    const name = match[1].toLowerCase();
    const value = match[3] ?? match[4] ?? match[5] ?? "";
    if (name.startsWith("on") || name === "style" || name === "srcset") continue;

    if (tag === "a" && name === "href" && isSafeUrl(value)) {
      attrs.push(`href="${value.replace(/"/g, "&quot;")}"`);
      attrs.push('rel="noopener noreferrer"');
      if (/^https?:/i.test(value)) attrs.push('target="_blank"');
      continue;
    }
    if ((tag === "img" || tag === "video" || tag === "source") && name === "src" && isSafeUrl(value)) {
      attrs.push(`src="${value.replace(/"/g, "&quot;")}"`);
      continue;
    }
    if (tag === "img" && name === "alt") {
      attrs.push(`alt="${String(value).replace(/"/g, "&quot;")}"`);
      continue;
    }
    if (tag === "video" && (name === "controls" || name === "playsinline" || name === "poster")) {
      if (name === "poster") {
        if (isSafeUrl(value)) attrs.push(`poster="${value.replace(/"/g, "&quot;")}"`);
      } else {
        attrs.push(name);
      }
    }
    if (tag === "source" && name === "type" && /^video\//i.test(value)) {
      attrs.push(`type="${value.replace(/"/g, "&quot;")}"`);
    }
  }

  if (tag === "img" && !attrs.some((item) => item.startsWith("src="))) return null;
  if ((tag === "video" || tag === "source") && !attrs.some((item) => item.startsWith("src="))) return null;
  if (tag === "video" && !attrs.includes("controls")) attrs.push("controls");
  if (tag === "video" && !attrs.includes("playsinline")) attrs.push("playsinline");
  return attrs.length ? ` ${attrs.join(" ")}` : "";
}

function sanitizeBlogHtml(value) {
  let html = String(value || "").trim();
  if (!html) return "";

  html = html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript:/gi, "");

  if (!/<[a-z][\s\S]*>/i.test(html)) {
    return html
      .split(/\n{2,}/)
      .map((block) => `<p>${block.replace(/\n/g, "<br>")}</p>`)
      .join("");
  }

  return html.replace(/<\/?([a-z0-9]+)(\s[^>]*)?>/gi, (full, rawTag, rawAttrs) => {
    const tag = String(rawTag || "").toLowerCase();
    const closing = full.startsWith("</");
    if (!ALLOWED_TAGS.has(tag)) return "";
    if (closing) return `</${tag}>`;
    if (tag === "br") return "<br>";
    const attrs = sanitizeAttrs(tag, rawAttrs || "");
    if (attrs == null) return "";
    if (tag === "img") return `<img${attrs}>`;
    return `<${tag}${attrs}>`;
  });
}

function normalizeTags(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 8);
  }
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function publicBlogCard(post) {
  const excerpt = String(post?.excerpt || "").trim() || excerptFromContent(post?.content || "");
  return {
    _id: post._id,
    slug: post.slug,
    title: post.title,
    excerpt,
    coverImage: post.coverImage || "",
    videoUrl: post.videoUrl || "",
    playbackUrl: post.playbackUrl || "",
    author: post.author || "",
    tags: Array.isArray(post.tags) ? post.tags : [],
    publishedAt: post.publishedAt || post.createdAt || "",
    seo: post.seo || {},
    status: post.status || "draft",
  };
}

function publicBlogPost(post) {
  return {
    ...publicBlogCard(post),
    content: sanitizeBlogHtml(post.content || ""),
  };
}

module.exports = {
  sanitizeBlogHtml,
  stripHtml,
  excerptFromContent,
  normalizeTags,
  publicBlogCard,
  publicBlogPost,
};
