# Recovery: a server died

Use this when a server is gone and you're setting up a new one. You need:

- the old `.env`, or at least its `SERVER_NAME`, `KOPIA_PASSWORD` and R2 keys
- Node.js 24 or newer (Kopia comes with the app: `npm ci` downloads the pinned version)

Use the **same `SERVER_NAME`** as the dead server. That's how the tool finds its backups in R2.

## 1. Set up the tool

```sh
git clone <repo> ~/kopia-backup && cd ~/kopia-backup
npm ci --omit=dev          # also downloads and checks bin/kopia
cp /wherever/old.env .env
```

## 2. Connect to the existing backups

```sh
npm run init
```

This connects to the repository already in R2. It never creates a new one over it, and it keeps the
keep rules stored there.

## 3. See what's there

```sh
npm run cli -- list                    # every project that has backups
npm run cli -- list shop-api           # one project's snapshots, newest first
```

Projects marked "backups only, not set up on this server" are fine. You'll add their settings back in step 5.

## 4. Restore each project

```sh
npm run cli -- restore shop-api --to /srv/shop-api
# a specific point in time:  --at 2026-11-20   or   --at <snapshot-id>
```

You get:

- `/srv/shop-api`: the project folder, including `.git` (history, branches, stashes) and included files such as `.env`
- `/srv/shop-api.restore/extras/`: the nginx/systemd files, under their original paths
- `/srv/shop-api.restore/meta/`: git info, the uncommitted diff, and the project's settings

The command then prints what to run next:

- `sudo install …` lines that put the extra files back where they were
- `sudo systemctl daemon-reload` and `sudo nginx -t && sudo systemctl reload nginx`
- a `cp …` line that re-adds the project's backup settings on this server. Check the folder path in it first.

## 5. Resume backups

1. Run the `cp …` line from step 4 for each project.
2. Install the service:
   ```sh
   # edit YOUR_USER in the file first
   sudo cp deploy/kopia-backup.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now kopia-backup
   ```
3. Point the Cloudflare Tunnel at the new server.

Backups continue on top of the same history. Nothing is uploaded again, because deduplication sees
the files are already in R2.

## The one thing that can't be recovered

If `KOPIA_PASSWORD` is lost, the backups can't be read by anyone. Keep a copy of `.env`, or at least that
password and the R2 keys, somewhere off the server, such as a password manager.
