# kopia-backup

Backs up project folders, plus their nginx/systemd files, to Cloudflare R2 using
[Kopia](https://kopia.io), with a small dashboard to manage projects and see what's backed up.

- **Kopia** does the storage work: encryption, deduplication (each daily backup uploads only what
  changed), compression, retention and integrity checks.
- **This tool** decides what goes into each backup, runs the schedules, alerts you on Telegram and
  serves the dashboard.

## What one backup contains

For each project, a staging folder is built in `data/stage/<name>/` and snapshotted:

```
project/   the project folder: everything git doesn't ignore, the .git folder,
           minus "leave out" patterns, plus "always include" (e.g. .env), which wins over both
extras/    extra files with their full path kept, e.g. extras/etc/nginx/sites-available/shop
meta/      git.json (commit, branch, remote, uncommitted/unpushed counts),
           uncommitted.patch, project.json, backup.json
```

Files are hard-linked into the stage (instant, no extra disk space) when the stage is on the same
disk as the project; otherwise they're copied. The stage is deleted after every run.
Snapshots are tagged `project:<name>` and `git:<commit>`.

Folders that aren't git repositories follow their `.gitignore` files if they have any.

## Setup (on each server)

1. **Install Node.js 24 or newer.** Kopia doesn't need installing: `npm ci` downloads the pinned version
   from GitHub into `bin/kopia` and checks its SHA-256.
2. **Get the code and configure it:**
   ```sh
   git clone <this repo> ~/kopia-backup && cd ~/kopia-backup
   npm ci --omit=dev        # also installs bin/kopia
   cp .env.example .env
   npm run cli gen-password     # use the output as KOPIA_PASSWORD, run again for ACCESS_BYPASS
   nano .env
   ```
   Store `KOPIA_PASSWORD` in your password manager as well. **Without it, the backups can't be restored.**
3. **R2:** create a bucket and an API token with *Object Read & Write* on that bucket.
   Both servers can use the same bucket: each one stores under its own `SERVER_NAME/` folder.
   A token can't be limited to one folder, though, so a server that gets hacked could delete the other
   server's backups. Use two buckets if that worries you.
   **Don't add R2 bucket lock rules.** Kopia has to delete its own temporary files, and with a lock every run
   fails and cleanup never happens. This was tested: the data stays safe, but backups report failure and storage grows forever.
4. **Create the repository:** `npm run init` (on a fresh machine with an existing repository, this connects to it instead).
5. **Run it as a service:** edit `YOUR_USER` in `deploy/kopia-backup.service`, then
   ```sh
   sudo cp deploy/kopia-backup.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now kopia-backup
   ```
6. **Dashboard access:** point a Cloudflare Tunnel at `http://localhost:8080`, protect the hostname with a
   Cloudflare Access application, and set `UI_ALLOWED_HOSTS`, `ACCESS_MAILS`,
   `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` in `.env`. The dashboard checks Access's signed token itself,
   so it doesn't rely on the tunnel alone.

**Alerts:** create a Telegram bot with @BotFather, send it a message, put `TELEGRAM_BOT_TOKEN` and
`TELEGRAM_CHAT_ID` in `.env`, then check with `npm run cli -- test-alert`.

**Emergency access** (Cloudflare down): `ssh -L 8080:localhost:8080 you@server`, open
http://localhost:8080 and sign in with the `ACCESS_BYPASS` token.

The service runs as your user, so it can only back up files your user can read. A file it can't read
is reported in the run and on Telegram. It is never skipped silently.

## Using it

Add and edit projects, schedules and retention in the dashboard. Projects are stored as JSON files in
`data/projects/` if you'd rather edit them by hand (the service picks changes up when you save in the UI;
restart it after hand edits).

```sh
npm run cli -- list                  # projects
npm run cli -- list shop-api         # snapshots of one project
npm run cli -- run shop-api          # back up now
npm run cli -- preview shop-api      # what would be backed up
npm run cli -- verify --percent 10   # re-read 10% of stored files from R2 and check them
npm run cli -- restore shop-api --to /srv/shop-api-restored [--at 2026-11-20 | <snapshot-id>]
```

`restore` puts the project (including `.git`, so history, branches and stashes come back) in `--to`, and
extras + meta next to it in `<to>.restore/`, then prints the `sudo install …` commands to put extras back.

**Switching bucket or `SERVER_NAME`:** the connection is saved in `data/kopia/`. If `.env` stops matching it,
every command refuses to run instead of quietly using the old location. To switch, delete `data/kopia/` and run `npm run init`.

## Kopia version

The app runs only the Kopia version pinned in `src/kopia-pin.ts` (currently 0.23.1) and refuses to start with any
other, because Kopia's flags and JSON output can change between releases. To upgrade: update the version and both
checksums there (from the release's `checksums.txt`), run `npm run kopia:install && npm test`, and roll out only if every test passes.

**Restoring on a brand-new server:** install Node, clone this repo, use the same `.env`
(same `SERVER_NAME`, `KOPIA_PASSWORD` and R2 keys), run `npm run init`, then `restore`.

## Tests

```sh
npm test
```

The end-to-end test uses a real Kopia binary with a local folder as the repository: backup, incremental
backup, restore (including git history), verify, auth and the dashboard API.
