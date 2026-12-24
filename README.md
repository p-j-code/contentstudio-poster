# ContentStudio Social Poster

The publishing part of ContentStudio, a set of three services for small-business marketing. It takes finished videos, images and texts, shows them to a person for approval, and posts the approved ones to Instagram, Facebook and YouTube. LinkedIn is built in too, but [does not work at the moment](#limits).

The other two: the [content factory](https://github.com/p-j-code/contentstudio-factory), which makes the content, and the [outreach agent](https://github.com/p-j-code/contentstudio-outreach), which links new leads to posts.

The sample setup is a made-up company, "Acme", selling software to independent bakeries in Pune. All names and texts in this repository are invented.

> **It is safe to clone and run.** As shipped, `DRY_RUN` is on: a piece goes through every step, but nothing is sent to a social network, and you need no account.

![The dashboard with four sample pieces waiting for approval](docs/dashboard.png)

## What it does

- **Checks new content.** A folder or ZIP file arrives. Missing files, unsuitable images, duplicate ids and unsafe ZIP paths are caught before anybody can approve the piece.
- **Waits for approval** in a web dashboard: preview each platform, edit captions, post now or schedule. A Telegram bot can approve too.
- **Posts reels, stories, carousels, images, long videos and texts.** Each platform is its own job in a queue, so one failure does not stop the others.
- **Avoids posting twice.** Job ids are predictable, and each upload saves its progress. After a crash or a lost connection, work goes on where it stopped.
- **Tells the outreach agent** which posts are live, with a signed webhook that is repeated until it arrives.
- **Watches the logins.** When Meta's access expires, it sends a login link on Telegram.
- **Can run by itself**, if you want: approve everything or only marked pieces, up to a daily limit. This is off by default.

## How it works

```mermaid
flowchart LR
    F["Content factory<br>or any script"] -->|"folder or ZIP"| W[Watcher]
    W -->|checked piece| D["Dashboard<br>a person approves"]
    D -->|"one job per platform"| Q[("Queue<br>Redis")]
    Q --> P["Worker<br>posts"]
    P --> S["Instagram, Facebook,<br>YouTube, LinkedIn"]
    P -->|"signed webhook"| O["Outreach agent"]
    T["Token refresher"] -.->|valid logins| P
```

There is no database. A piece is a folder that moves from `PENDING` to `IN_PROGRESS` to `PUBLISHED` or `FAILED`, and everything that happened to it is in its `publish_log.json`. Redis only holds the queue and the access tokens.

The interesting part is what happens when something breaks in the middle:

- **Approving** changes a folder and a queue. The dashboard first moves the folder and saves the old state, then adds the jobs in one step. If Redis does not answer, it asks later whether the jobs arrived instead of guessing. See [`handoff.js`](services/approval-ui/lib/handoff.js) and [`queue-commit.js`](shared/queue-commit.js).
- **Posting** can stop between "uploaded" and "published". Each step that creates something on a platform is saved, so the next attempt continues from there. See [`checkpoint.js`](services/queue-worker/checkpoint.js).
- **Reporting** a post must not be forgotten after a crash. The message is on disk before the folder moves to `PUBLISHED`. See [`content-posted.js`](shared/content-posted.js).

The other two services are the content factory, which makes the content, and the outreach agent, which links new leads to posts. This one works without them. The contract is in [docs/integration.md](docs/integration.md), and the format of a piece is in [docs/folder-format.md](docs/folder-format.md).

## Try it without accounts

With Docker:

```bash
cp .env.example .env
mkdir -p content/PENDING
cp -R samples/* content/PENDING/
docker compose up --build
```

Without Docker, you need Node.js 22 or later and Redis on port 6379:

```bash
npm ci
cp .env.example .env
mkdir -p content/PENDING
cp -R samples/* content/PENDING/
npm run start:watcher      # each in its own terminal
npm run start:worker
npm run start:dashboard
```

Then open <http://localhost:4100>. After a few seconds the four samples wait for approval. Click **Post Now** on one of them: it moves to Published, with made-up post ids that begin with `dry-run-`.

## Post for real

1. Fill in the accounts you want to use in `.env`. The comments there say where each value comes from.
2. For YouTube and LinkedIn, run `node scripts/setup-youtube-oauth.js` or `node scripts/setup-linkedin-oauth.js` to get the tokens.
3. Instagram fetches images from a public address, so images and carousels also need a Cloudflare R2 bucket. `node scripts/check-r2.js` tests it.
4. Set `APPROVAL_SECRET`. Anybody who can open the dashboard can post.
5. Empty the content folder of dry-run pieces, set `DRY_RUN=false` and restart.

A platform that is not set up fails at once, without a request, and the piece shows which setting is missing. The other platforms are not affected. To leave a platform out, use `target_platforms` in the metadata.

## Tests

```bash
npm test             # needs curl, but no Redis, network or accounts
npm run validate     # checks that settings, packages, job types, samples and links fit together
```

The tests replace the platforms with stand-ins. They show that the poster sends the requests it means to send, not that a platform accepts them.

## Limits

- **LinkedIn does not work.** Every logged attempt with a real account failed, because of a retired API version, an expired login and a missing permission. The code and its tests are here, but do not rely on them.
- **This copy has not posted anything itself.** The private version it comes from published 172 posts from 62 pieces on Instagram, Facebook and YouTube between June and September 2026. The code was then cleaned up for this repository and has only been run in dry run since.
- One gap remains against posting twice: when a platform publishes a post but its answer gets lost, the next attempt cannot know that and may post again.
- It is a personal project for one operator and one server. All services must share one disk.
- There are no user accounts. One shared secret opens the dashboard. Keep it on a private network, or put HTTPS in front of it.
- Schedules and the daily limit use India time (IST). This is fixed in the code.
- Only Instagram and Facebook can have several accounts. The token refresher renews only the default one.
- The dashboard approves finished pieces only. A piece that waits for approval inside the content factory needs a request to the factory's control API; there is no button for it here.
- Posting to Facebook groups is off, because Meta withdrew the API for it.
- `npm audit` reported three moderate advisories on 24 December 2026, all through BullMQ 4. One is in `cron-parser`, which BullMQ uses for repeating jobs, and one is in `uuid`, for three functions with a buffer argument. This app uses neither. The fix is BullMQ 6, which refuses most of this app's job ids because they contain `::`. Moving to it needs new ids and a plan for jobs that are already waiting.

## Project layout

| Path | Contents |
|---|---|
| `services/watcher/` | Unpacks and checks new pieces |
| `services/approval-ui/` | Dashboard (Express, no front-end framework), automation, Telegram bot |
| `services/queue-worker/` | Takes jobs from the queue; one poster per platform in `posters/` |
| `services/token-refresher/` | Checks logins every six hours |
| `shared/` | Folder states, locks, job ids, queueing, webhook delivery |
| `samples/` | Four pieces to try |
| `scripts/` | Login helpers and the validation script |

## Licence

[MIT](LICENSE). Licences of installed third-party code are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
