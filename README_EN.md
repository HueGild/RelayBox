<div align="center">

# <img src="public/logo.png" width="32" height="32" align="center"> RelayBox

**A self-hosted file sharing & personal cloud drive running purely on Cloudflare (Workers + D1 + R2 + Static Assets).**

[![GitHub Stars](https://img.shields.io/github/stars/HueGild/relaybox?style=flat-square&logo=github)](https://github.com/HueGild/relaybox/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/HueGild/relaybox?style=flat-square&logo=github)](https://github.com/HueGild/relaybox/network/members)
[![License](https://img.shields.io/github/license/HueGild/relaybox?style=flat-square)](https://github.com/HueGild/relaybox/blob/main/LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1%20%2B%20R2-F38020?style=flat-square&logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)

[简体中文](README.md) | **English**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/HueGild/relaybox)

</div>

## Features

- **Built-in R2 Proxy & Presigned Modes**: Proxy mode works out of the box without S3 API keys. Presigned mode lets the browser PUT files directly to the bucket up to the default 100 MiB threshold. Larger files use resumable chunks through the Worker by default, with optional browser multipart uploads, up to `MAX_UPLOAD_SIZE` (default 5 GiB).
- **Dynamic External S3 / R2 Pools**: Mount extra R2/B2/MinIO buckets from the web UI (AES-GCM encrypted credentials), optional `publicDomain` 302 preview redirect, and cross-pool streaming migration.
- **Sub-Accounts & Temporary Test Accounts (v3.8.0)**: Create regular sub-accounts or expiring/quota-limited guest accounts (with 1-click presets for regular, 24h read-write test, and 7d read-only demo), PBKDF2-SHA256 Web Crypto password hashing, strict folder subtree sandboxing, per-user storage quotas, instant session kick/revocation, and 120s auto-hiding credential summaries.
- **Sharing, Pickup Codes & Drop Links**: File/folder shares with extraction codes, independent expiry, download limits, burn-after-reading, 5-char pickup codes, Share Management Center, browser-side ZIP download, and write-only visitor drop boxes (`/d/:token`).
- **GitHub Release Auto-Pull & Ops Dashboard (v3.6–v3.7)**: Pull GitHub Release assets manually or subscribe to scheduled watches (with tokenless HTML fallback and auto-replace to trash), plus D1-aggregated storage/download stats, 30-day security audit logs, file pinning/notes, pre-upload SHA-256 dedup, and a `Ctrl+K` command palette.
- **Modern SPA + PWA, WebDAV & Telegram Alerts**: URL folder routing (`/?folder=<id>`), Markdown preview & code line numbers, inline text editor & Pastebin, WebP image compression, video thumbnail capture, custom wallpapers, 7-day recycle bin, `/dav` WebDAV mount, `/api/raw-upload` API tokens, and Telegram notifications.

## One-Click Deploy (Recommended)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/HueGild/relaybox)

1. Enable **R2** in your Cloudflare Dashboard (10 GB/month free tier; payment method required on file, $0 within free tier).
2. Click **Deploy to Cloudflare** above — Cloudflare clones this repo to your GitHub, automatically provisions a **D1 database** and **R2 bucket**, applies the D1 migrations, and deploys your Worker.
3. Set the `UPLOAD_PASSWORD` secret in the deployment form. If the field is absent, add the secret under **Settings → Variables and Secrets**. Admin login and password-based authorization stay disabled until it is configured.
4. Open your Worker URL and sign in with a blank username and your admin password. To enable single-request presigned uploads, add `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_ACCOUNT_ID`, and allow `PUT` from your site origin in bucket CORS.

## Manual CLI Deploy

```sh
git clone https://github.com/HueGild/relaybox.git
cd relaybox
npm install
npx wrangler d1 create relaybox    # paste database_id into wrangler.toml
npx wrangler r2 bucket create relaybox
npx wrangler secret put UPLOAD_PASSWORD
npm run deploy
```

## Using RelayBox

Pick or drop a file after signing in to start the upload. Files are private by default. Select **Share** on a completed upload to create a link and pickup code. Expand the share options to set an expiry, access code, or download limit.

Open **管理 (Manage)** on desktop or mobile for storage pools, accounts, integrations, usage statistics, and WebDAV setup.

## Configuration

| Variable / Secret | Type | Required | Default | Notes |
|---|---|---|---|---|
| `UPLOAD_PASSWORD` | Secret | **Yes** | — | Main admin password and legacy encryption fallback |
| `RELAYBOX_DATA_KEY` | Secret | No | — | Independent encryption key for stored credentials |
| `RELAYBOX_DIRECT_MULTIPART` | Var | No | `false` | Enable browser multipart upload in presigned mode |
| `MAX_UPLOAD_SIZE` | Var | No | `5368709120` (5 GB) | Single-file upload cap in bytes |
| `R2_BUCKET` | Var | No | `relaybox` | Built-in R2 bucket name (presign mode) |
| `R2_ACCESS_KEY_ID` | Secret | No | — | Optional; only for presigned direct upload |
| `R2_SECRET_ACCESS_KEY` | Secret | No | — | Optional; only for presigned direct upload |
| `R2_ACCOUNT_ID` | Secret | No | — | Optional; only for presigned direct upload |

## Upgrading and transfer settings

- Apply D1 migration `0010_audit_followups.sql` before deploying the new Worker. `npm run deploy` applies pending migrations first. Restart single-request presigned uploads that were signed before the upgrade and have yet to register.
- To enable browser multipart uploads in presigned mode, configure R2 S3 access and allow your site origin, `PUT`, and request headers such as `Content-Type` in bucket CORS. Add `ETag` to `ExposeHeaders`, then set `RELAYBOX_DIRECT_MULTIPART=true`. When a browser PUT fails or its ETag is unavailable, the client can fall back to the Worker using the same multipart task.
- RelayBox rechecks access after a visibility change or share revocation. Previously issued R2 download URLs remain valid until their expiry. Public bucket URLs and caches are governed by the external public domain configuration.
- Limited shares count each authorized file download. Recipients can choose ZIP entries. If some downloads fail, the ZIP contains the successful files and the page reports the remainder.

## Rotating the admin password

Set an independent, securely generated `RELAYBOX_DATA_KEY` Cloudflare secret and back it up separately. Keep the original `UPLOAD_PASSWORD` during the upgrade. If you already changed the password, temporarily set `RELAYBOX_LEGACY_KEY` to the previous value.

After deploying, sign into the site as the main admin and run this in the browser console. Each call migrates up to 12 stored credentials.

```js
await fetch('/api/admin/migrate-credentials', { method: 'POST' }).then(r => r.json())
```

Repeat until the response shows `remaining: false` and `failed: 0`. If any fail, check the old password or re-save the affected credentials. Verify integrations before changing `UPLOAD_PASSWORD` and removing the temporary legacy secret. The upgrade requires D1 migration `0009_file_integrity.sql`. `npm run deploy` runs the migrations before deploying the Worker.

## Tests

Use Node.js 22.13 or newer. GitHub Actions runs the tests on Node.js 24.

```sh
npm ci
npm test
npm run test:worker  # Local Wrangler integration with D1 and R2
```

## License

[MIT](LICENSE)
