# kopia-backup

Backs up project folders and their nginx/systemd files to Cloudflare R2 with [Kopia](https://kopia.io),
plus a dashboard to manage projects and see what's backed up. Kopia handles encryption, deduplication,
retention and integrity checks. This tool picks the files, runs the schedules, sends Telegram alerts and
serves the dashboard.

## What a backup contains

```
project/   everything git doesn't ignore, the .git folder, minus "leave out", plus "always include" (e.g. .env)
extras/    extra files with their full path kept, e.g. extras/etc/nginx/sites-available/shop
meta/      git.json, uncommitted.patch, project.json, backup.json
```

This is built in `data/stage/<name>/` (hard links when it's on the same disk as the project, copies otherwise),
snapshotted, then deleted. Folders that aren't git repositories follow their `.gitignore` files.

**SQLite databases** (`.db`, `.sqlite`, `.sqlite3`, `.db3`, or anything with a `-wal`/`-journal` file next to it)
are detected automatically and backed up as a consistent copy taken with SQLite itself. Apps can keep running,
and the restored database contains every committed transaction. Their `-wal`/`-shm`/`-journal` files are folded into that copy.

## Setup (each server)

1. Install Node.js 24+. Kopia comes with the app: `npm ci` downloads the pinned version into `bin/kopia`.
2. Get the code and configure it:
   ```sh
   git clone <this repo> ~/kopia-backup && cd ~/kopia-backup
   npm ci --omit=dev
   cp .env.example .env
   npm run cli gen-password     # for KOPIA_PASSWORD, run again for ACCESS_BYPASS
   nano .env
   ```
   Save `KOPIA_PASSWORD` in your password manager. **Without it, the backups can't be restored.**
3. R2: one bucket, plus a token with *Object Read & Write* on it. Servers can share a bucket (each uses
   its own `SERVER_NAME/` folder), but any server's token can delete the other's data. Use two buckets
   to avoid that. **Don't add bucket lock rules:** Kopia must delete its temporary files, so every run would fail.
4. `npm run init` creates the repository, or connects to an existing one.
5. Install the service. This fills in your user, this folder and Node 24+ (including `node-26` on versioned systems):
   ```sh
   ./deploy/install-service.sh          # --print to only show the unit
   sudo systemctl enable --now kopia-backup
   ```
6. Point a Cloudflare Tunnel at `http://localhost:8080` and protect it with a Cloudflare Access app.
   Set `UI_ALLOWED_HOSTS`, `ACCESS_MAILS`, `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` in `.env`.
7. Telegram: create a bot with @BotFather, send it a message, set `TELEGRAM_BOT_TOKEN` and
   `TELEGRAM_CHAT_ID`, then run `npm run cli -- test-alert`.

**Emergency access** (Cloudflare down): `ssh -L 8080:localhost:8080 you@server`, open http://localhost:8080
and sign in with `ACCESS_BYPASS`.

The service runs as your user. Files your user can't read are reported in the run and on Telegram.

## Using it

Manage projects, schedules and retention in the dashboard. Projects are JSON files in `data/projects/`
(restart the service after editing them by hand).

```sh
npm run cli -- list [name]
npm run cli -- run <name>
npm run cli -- preview <name>
npm run cli -- verify --percent 10
npm run cli -- restore <name> --to <dir> [--at 2026-11-20 | <snapshot-id>]
```

To recover after a server dies, see [RECOVERY.md](RECOVERY.md).

To switch bucket or `SERVER_NAME`, delete `data/kopia/` and run `npm run init`. Until then, commands refuse
to run if `.env` doesn't match the saved connection.

## Kopia version

Pinned in `src/kopia-pin.ts` (0.23.1). Any other version is refused, because flags and JSON output can change.
To upgrade, update the version and checksums there, then run `npm run kopia:install && npm test`.

## Tests

`npm test` runs end to end with the bundled Kopia and a local folder as the repository.
