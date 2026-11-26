const sanitizeHtml = require("sanitize-html");

const OPTIONS = {
  allowedTags: [
    "h2", "h3", "h4", "p", "br", "hr", "strong", "b", "em", "i", "u", "s",
    "blockquote", "cite", "ul", "ol", "li", "a", "img", "figure", "figcaption", "span",
  ],
  allowedAttributes: {
    a: ["href", "target", "rel"],
    img: ["src", "alt", "width", "height"],
    "*": ["class", "id"],
  },
  allowedSchemes: ["http", "https", "mailto", "tel"],
  transformTags: {
    a: sanitizeHtml.simpleTransform("a", { rel: "noopener noreferrer" }),
  },
};

const cleanHtml = (html = "") => sanitizeHtml(String(html), OPTIONS);

const readTimeMinutes = (html = "") => {
  const words = sanitizeHtml(String(html), { allowedTags: [], allowedAttributes: {} }).split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
};

module.exports = { cleanHtml, readTimeMinutes };
