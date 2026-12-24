# Integration with the other ContentStudio services

- **Content factory**: makes posts and puts a tracking token in captions.
- **Social poster**: this service. It publishes the posts and reports them.
- **Outreach agent**: links leads to posts.

The names below are shared between repositories. Changing one side only breaks the link between leads and posts without an error on the other side.

## 1. Finished pieces: `CONTENT_ROOT/PENDING`

The factory and the poster share one folder. The factory puts each piece there as `<brand>__<folder>.zip`. A plain folder works too. [folder-format.md](folder-format.md) describes the names, files and fields.

The factory also writes `captions/telegram.txt`, which the poster does not use. A piece that was ordered with autonomy `SILENT` has `"auto_post_policy": "auto"`: the poster may publish it without a person, if its own auto-approve allows that. The poster does not report back to the factory.

## 2. Published posts: `POST /webhook/content-posted`

The poster sends this to `CONTENT_POSTED_WEBHOOK_URL` after a piece has moved to `PUBLISHED`. Set that variable to the address of the outreach agent; the path is added to it.

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-ContentStudio-Signature` | `sha256=<hex>`: HMAC-SHA256 of the exact request body, keyed with `CONTENT_POSTED_WEBHOOK_SECRET` |

```json
{
  "brand": "acme",
  "account_key": "default",
  "content_id": "2026-01-15-bread-storage",
  "pillar": "education",
  "format": "CAROUSEL",
  "cta_token": "bread_storage_01",
  "posts": [
    {
      "platform": "instagram_carousel",
      "platform_post_id": "17840000000000001",
      "permalink": "https://www.instagram.com/p/EXAMPLE/",
      "posted_at": "2026-01-15T09:30:00.000Z"
    }
  ],
  "delivery_id": "content-posted-v1-<sha256>"
}
```

- `platform` includes the kind of post: `instagram_reel`, `facebook_album`, `linkedin_text`, `youtube` and so on.
- `content_id`, `pillar`, `format`, `cta_token` and `permalink` can be `null`.
- Platforms that failed are left out. If all of them failed, nothing is sent.
- Only the posts that are live at that moment are reported. Stories that follow a day later, and platforms that work after a manual retry, are not.
- Without an address, no message is written. Without a secret, it waits on disk: an unsigned request is never sent.

**Delivery.** The message is written to disk before the piece moves to `PUBLISHED`, so a crash cannot lose it. It counts as delivered after a `2xx` answer, unless the body contains `"ok": false`, `skipped` or `rejected`. The outreach agent answers `200` with `skipped` when the signature is wrong, for example. Anything else is tried again with growing pauses, up to an hour.

A message can therefore arrive twice. The body stays the same, including `delivery_id`, so the receiver can recognise a repeat.

## 3. Tracking token: `ref:<cta_token>`

The factory puts a line such as `ref:bread_storage_01` in the captions and the token itself in `_metadata.json`. The poster publishes captions as they are and passes the token on in the webhook. When a person's message contains the line, the outreach agent links the lead to that post.

## 4. Making content from the dashboard: the factory's control API

The dashboard and the Telegram bot can order new pieces, retry failed ones and manage series. The browser never talks to the factory. It calls `/factory/...` on the poster, which adds the secret in the `X-ContentStudio-Control-Secret` header.

| Dashboard | Factory |
|---|---|
| `GET /factory/brands`, `/factory/pillars`, `/factory/pieces`, `/factory/series` | the same path without `/factory` |
| `POST /factory/generate`, `POST /factory/series` | `POST /generate`, `POST /series` |
| `POST /factory/pieces/:id/retry` | `POST /pieces/:id/retry` |
| `POST /factory/series/:id/run`, `/pause`, `/delete` | `POST /series/:id/run`, `/pause`, `/delete` |

The dashboard has no button for pieces that wait for approval in the factory (autonomy `REVIEW`). They are approved, rejected or made again with a direct request to the factory's control API. The approval in this dashboard is a separate step for finished pieces.

Requests that create something carry an `Idempotency-Key`, so a repeated click or a retry after a timeout creates it once. While the factory is not running, these panels show an error and the rest of the dashboard works as usual.

## 5. Status of the outreach agent

The Telegram bot's `/status` and `/outreach` commands read `GET /health` and `GET /admin/queues` from `OUTREACH_BASE_URL`. The second one is sent with `ADMIN_QUEUES_SECRET` in the `x-contentstudio-admin-token` header.

## Shared settings

| Variable here | Set in the other service as |
|---|---|
| `CONTENT_ROOT` | the same folder in the factory |
| `FACTORY_CONTROL_SECRET` | the same variable and value in the factory |
| `FACTORY_CONTROL_URL` | (the factory's address) |
| `CONTENT_POSTED_WEBHOOK_SECRET` | the same variable and value in the outreach agent |
| `ADMIN_QUEUES_SECRET` | the same variable and value in the outreach agent |
| `CONTENT_POSTED_WEBHOOK_URL`, `OUTREACH_BASE_URL` | (the outreach agent's address) |
