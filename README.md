# Halftone

A digital-goods storefront with Nano checkout through Nanswap Pay, plus a password-protected admin area. Node 22.13+, Express 5, PostgreSQL (file bytes are stored in the database), no build step.

## Run locally

```bash
npm install
cp .env.example .env     # then fill in the values
npm start                # http://localhost:3000
npm test                 # needs DATABASE_URL pointing at a PostgreSQL server
```

## Configuration

All secrets and settings come from environment variables. Locally, put them in `.env`. On Railway, set them as service variables. `.env` is git-ignored.

| Variable | Required | Purpose |
| --- | --- | --- |
| `APP_URL` | Yes in production | Public URL of the store, e.g. `https://store.example.com`. Used for Nanswap webhooks. |
| `DATABASE_URL` | Yes | PostgreSQL connection string. On Railway, reference the Postgres service's `DATABASE_URL`. |
| `ADMIN_EMAIL` | Yes | The only email allowed to create the admin account. |
| `ADMIN_SIGNUP_CODE` | Yes | Second secret required to create the admin account. Use a long random string. |
| `NANSWAP_PAY_API_KEY` | Yes for checkout | Sent as `x-nanswap-pay-key` when creating invoices. |
| `NANSWAP_PAY_WEBHOOK_SECRET` | Yes for checkout | Verifies `x-nanswap-sig` on webhooks. |
| `NANSWAP_PAY_API_BASE` | No | Defaults to `https://api.nanswap.com/pay`. |
| `STORE_NAME`, `STORE_TAGLINE`, `STORE_CURRENCY` | No | Branding and price currency (default `USD`). |
| `PORT` | No | Set automatically by Railway. |

See `.env.example` for the full list.

## Admin area

Open `/admin`. The first visit shows a sign-up form. It accepts only `ADMIN_EMAIL` together with `ADMIN_SIGNUP_CODE`, and it closes as soon as one admin exists. After that, sign in with the password you chose (at least 12 characters).

From the admin area you can manage products and uploads, view and sync orders, export orders as CSV, edit store settings, and change your password. Changing the password signs out all sessions.

## Payments

1. A buyer checks out, and the server creates a Nanswap invoice for the order total in XNO.
2. The buyer pays the payment link.
3. Nanswap posts status updates to `APP_URL/api/webhooks/nanswap`. The order completes only on a verified `completed` status, and the amount must match.
4. Download links unlock once the order is completed. Webhook replays are ignored. A refunded order stays refunded.

In the Nanswap dashboard, set the webhook URL to `https://<your-domain>/api/webhooks/nanswap` and copy the secret into `NANSWAP_PAY_WEBHOOK_SECRET`.

## Deploy on Railway

1. Push this repo to GitHub, then create a Railway project from it.
2. Add a PostgreSQL service to the project. No volume is needed: product files are stored in the database.
3. Set the variables above, with `NODE_ENV=production`, `DATABASE_URL` referenced from the Postgres service, and `APP_URL` set to the Railway domain (or your custom domain).
4. Railway uses `railway.json`: it starts `node src/server.js` and checks `/api/health`.

## Products

Six starter products are seeded from `seed/files` on first start. Add or replace products in the admin area. Uploads are stored in the `stored_files` table in PostgreSQL.
