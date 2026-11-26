# Digi Art's Store API (Node + Express + MongoDB)

    cp .env.example .env        # set MONGODB_URI (Atlas) and JWT_SECRET
    npm install
    npm run seed:admin          # creates the admin from ADMIN_* in .env
    npm run dev                 # http://localhost:8000

Endpoints follow `../frontend/API_CONTRACT.md`. In the frontend set `BACKEND_URL=http://127.0.0.1:8000`.

Admin auth: `POST /api/admin/login` with `{email, password}` or `{phone, password}` sets an `admin_token` JWT cookie
(httpOnly, Secure, SameSite=Strict, 12h) and returns a `csrf_token`. `src/middleware/auth.js` guards every `/api/admin/*` route
and requires that token in an `X-CSRF-Token` header on non-GET requests. The token is never returned in a response body.
Logout and password changes bump the admin's `token_version`, revoking all their sessions.

Hardening: login/OTP endpoints are rate limited (in memory, per process; the production reverse proxy must overwrite
`X-Forwarded-For` with the real client IP, because Next.js forwards a client-sent value), cross-site POSTs are rejected by `Origin`,
`helmet` sets security headers, `/api/admin` and `/api/auth` responses are `no-store`, and `DEV_OTP` is ignored when
`NODE_ENV=production`. Set `COOKIE_SECURE=false` only if you test over plain http in a browser that rejects Secure cookies
on localhost (e.g. Safari). `CLIENT_URL` may list several comma-separated origins.

Uploaded images are stored in `uploads/` and served at `/uploads/*`. Uploads may be up to 10 MB / 50 MP; `src/utils/images.js` converts each
one to WebP and saves three versions: `<id>-sm.webp` (480px, max 80 KB), `<id>-md.webp` (960px, max 200 KB) and `<id>.webp` (1920px, max 500 KB).
Run `npm run images:optimize` once on servers with older uploads to add their small/medium versions. If nginx sits in front,
set `client_max_body_size` high enough for a product form (up to 10 images).
