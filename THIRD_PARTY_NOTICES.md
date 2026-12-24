# Third-party notices

This repository contains no third-party code. The sample pictures and the sample video in `samples/` were made for it.

## Packages installed by npm

npm downloads these, and each package contains its own licence.

| Package | Licence |
|---|---|
| adm-zip, bullmq, chokidar, cookie-parser, express, formdata-node, node-fetch, redis | MIT |
| @aws-sdk/client-s3, sharp | Apache-2.0 |
| dotenv | BSD-2-Clause |

`sharp` also installs a prebuilt copy of [libvips](https://github.com/libvips/libvips), which is under the LGPL-3.0-or-later.

## Docker images

`Dockerfile` builds on the official `node` image and adds `curl`. `docker-compose.yml` starts Redis 7 from the official `redis` image. Redis 7.4 and later is under the Redis Source Available License or the Server Side Public License, not under an open-source licence. Any server that speaks the same protocol, such as Valkey, should work too, but this has not been tested.

## Services

The code can call Meta (Instagram and Facebook), YouTube, LinkedIn, Cloudflare R2 and Telegram. Their names belong to their owners, and this project is not connected with or endorsed by them. Your use of each service follows its own terms.
