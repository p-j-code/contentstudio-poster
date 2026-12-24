# The folder format

A piece of content is one folder. Whoever makes it, the content factory, a script or a person, puts it in `PENDING/`, either as a folder or as a ZIP file.

```
content/
  PENDING/                                new pieces, waiting for approval
    acme__2026-01-15-bread-storage/
      _metadata.json
      slide-1.png, slide-2.png, ...
      captions/                           optional
  IN_PROGRESS/                            approved, being posted
  PUBLISHED/                              done, live on at least one platform
  FAILED/                                 refused by the watcher, or nothing could be posted
  DELETED/                                removed in the dashboard, can be restored
```

The poster moves the folder from state to state and writes its own `publish_log.json` into it. [`samples/`](../samples) contains four complete pieces.

## Folder name

The name is `<brand>__<folder>`, for example `acme__2026-01-15-bread-storage`. It identifies the piece, so it must be unique.

- `<brand>` contains only `a-z`, `0-9` and `-`.
- `<folder>` must not contain `__`, `..`, `/` or `\`, and must not start with a dot. Letters, digits, `-`, `_` and `.` are a safe choice.
- A name without a valid brand is accepted and belongs to the default brand. A typing error in the brand, such as `Acme__...`, therefore gives no error, but the piece loses its brand.

## ZIP files

`<name>.zip` must contain exactly one folder, also called `<name>`. The watcher checks every path before it writes a file. It never overwrites an existing piece. A ZIP that it cannot use is renamed to `<name>.zip.rejected`, and the reason is in the log.

## `_metadata.json`

Only `id` is required. A piece without `format` is treated as a `REEL`.

| Field | Meaning |
|---|---|
| `id` | Unique within the brand, at most 200 characters. A second piece with the same id is refused, because the queue would ignore its posts. |
| `title` | Shown in the dashboard. |
| `format` | See the table below. |
| `media.images` | File names of the images, in order. Needed for `CAROUSEL` and `SINGLE_IMAGE`. |
| `captions` | `instagram`, `facebook`, `linkedin`, `youtube_title`, `youtube_description`. |
| `pillar` | The theme of the piece, such as `education`. |
| `createdAt` | ISO date, used for sorting. |
| `content_id`, `cta_token` | Passed on to the outreach agent. See [integration.md](integration.md). |
| `auto_post_policy` | `auto` allows posting without a person, if auto-approve is on in the mode `policy`. |
| `post_at` | ISO date. Once approved, the piece waits until then. |
| `account_key` | Posts through another Instagram and Facebook account. LinkedIn and YouTube have one account each. |
| `target_platforms` | Any of `ig`, `fb`, `linkedin`, `youtube`. Without it, the piece goes to every platform of its format. |
| `article_url` or `link` | The address of a `LINKEDIN_ARTICLE`. |

## Captions

A caption that is missing in `_metadata.json` is read from `captions/instagram.txt`, `facebook.txt`, `linkedin.txt`, `youtube_title.txt` or `youtube_description.txt`. Without a Facebook caption, the Instagram caption is used.

## Formats

| `format` | Files | Posted at once | A day later |
|---|---|---|---|
| `REEL` | `video.mp4`, optional `thumbnail.png` | Instagram, Facebook, LinkedIn, YouTube | Instagram and Facebook stories |
| `STORY` | `video.mp4` | With `target_platforms`: Instagram and Facebook stories. Without: like `REEL` | |
| `CAROUSEL` | images | Instagram carousel, Facebook album, LinkedIn carousel | |
| `SINGLE_IMAGE` | one image | Instagram, Facebook | |
| `YOUTUBE_LONG` | `video.mp4` | YouTube | |
| `LINKEDIN_ARTICLE` | none | LinkedIn, with a link | |
| `LINKEDIN_TEXT` | none | LinkedIn | |

Images must be at most 8 MB, at least 320 pixels on the short side, and between 4:5 and 1.91:1. These are the limits of Instagram and Facebook. The watcher checks them first, because otherwise a bad image would only show up after the piece is live on another platform.
