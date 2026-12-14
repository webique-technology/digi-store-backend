// Serves the R2 image bucket and accepts uploads from the backend.
// GET/HEAD: public, with hotlink protection (Referer) and CORS limited to ALLOWED_ORIGINS.
// PUT/DELETE: only with the UPLOAD_SECRET bearer token.

const KEY_PATTERN = /^[a-z]+\/[A-Za-z0-9_-]+\.(webp|jpe?g|png)$/;
const TYPES = { webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" };
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const allowedOrigins = (env) =>
  new Set(String(env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean));

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

const corsHeaders = (request, env) => {
  const origin = request.headers.get("Origin");
  return origin && allowedOrigins(env).has(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : { Vary: "Origin" };
};

// No Referer (direct visits, privacy settings, server-side fetches such as Next.js image optimisation) is allowed;
// a Referer from any other site is not.
const hotlinkBlocked = (request, env) => {
  const referer = request.headers.get("Referer");
  return referer ? !allowedOrigins(env).has(originOf(referer)) : false;
};

const authorized = (request, env) => {
  const sent = request.headers.get("Authorization") || "";
  const expected = `Bearer ${env.UPLOAD_SECRET || ""}`;
  if (!env.UPLOAD_SECRET || sent.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < sent.length; i++) diff |= sent.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
};

const text = (status, body, extra = {}) => new Response(body, { status, headers: { "Content-Type": "text/plain", ...extra } });

async function serve(request, env, ctx, key) {
  const cors = corsHeaders(request, env);
  if (hotlinkBlocked(request, env)) return text(403, "Hotlinking not allowed", cors);

  // Edge cache keyed on the path only, so allowed and blocked Referers share one cached object
  const cache = caches.default;
  const cacheKey = new Request(new URL(request.url).origin + "/" + key, { method: "GET" });
  let response = await cache.match(cacheKey);
  if (!response) {
    const object = await env.BUCKET.get(key);
    if (!object) return text(404, "Not found", cors);
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("ETag", object.httpEtag);
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("X-Content-Type-Options", "nosniff");
    response = new Response(object.body, { headers });
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }

  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors)) headers.set(k, v);
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(response.body, { status: 200, headers });
}

async function upload(request, env, key) {
  if (!authorized(request, env)) return text(401, "Unauthorized");
  const length = Number(request.headers.get("Content-Length") || 0);
  if (!length || length > MAX_UPLOAD_BYTES) return text(413, "Image too large");
  await env.BUCKET.put(key, request.body, { httpMetadata: { contentType: TYPES[key.split(".").pop()] } });
  return text(201, "Stored");
}

async function remove(request, env, ctx, key) {
  if (!authorized(request, env)) return text(401, "Unauthorized");
  await env.BUCKET.delete(key);
  ctx.waitUntil(caches.default.delete(new Request(new URL(request.url).origin + "/" + key)));
  return text(204, "");
}

export default {
  async fetch(request, env, ctx) {
    const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { ...corsHeaders(request, env), "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Max-Age": "86400" },
      });
    }
    if (!KEY_PATTERN.test(key)) return text(404, "Not found");
    if (request.method === "GET" || request.method === "HEAD") return serve(request, env, ctx, key);
    if (request.method === "PUT") return upload(request, env, key);
    if (request.method === "DELETE") return remove(request, env, ctx, key);
    return text(405, "Method not allowed", { Allow: "GET, HEAD, PUT, DELETE" });
  },
};
