# kopia-backup

Backs up project folders + extra files (nginx/systemd) to Cloudflare R2 using the `kopia` CLI, with a dashboard. Node 24+, TypeScript run directly by Node (no build step).

## Commands
- `npm test` — uses the bundled `bin/kopia` (installed by `npm ci` / `npm run kopia:install`)
- `npm run typecheck`
- `npm start` / `npm run cli -- <cmd>` — read `.env`

## Layout
- `src/stage.ts` — builds `data/stage/<name>/{project,extras,meta}` (hard link, else copy) that kopia snapshots
- `src/kopia.ts` — the only place that calls kopia
- `src/jobs.ts` — backup/verify runs, per-project lock files, retention sync
- `src/service.ts` — scheduler + one-at-a-time job queue
- `src/server.ts`, `src/auth.ts` — dashboard API; Cloudflare Access JWT (`ACCESS_MAILS`) or `ACCESS_BYPASS` token
- `web/` — Preact + htm, no build, no external CDNs (must work when Cloudflare is down)

## Rules
- Code must stay runnable by Node type stripping: no enums, namespaces or constructor parameter properties; import with `.ts` extensions.
- `.git` is backed up like any other folder. Don't special-case it.
- Snapshots are found by the `project:<name>` tag, never by source path.
- Never modify or chmod original files: staging uses hard links. Only touch paths inside the stage.
- Snapshot totals come from `rootEntry.summ`; kopia's `stats` only count what that run processed.
- On a machine without `data/settings.json`, adopt the repository's retention. Never push defaults over it.
- SQLite files are staged via `src/sqlite-snapshot-worker.ts` (VACUUM INTO), never linked. Never open a live database read-write, and never leave -wal/-shm files next to it (`test/sqlite.test.ts` checks both).
- Alerts go to Telegram only.
- Kopia is pinned in `src/kopia-pin.ts` and downloaded from GitHub into `bin/`. No package managers. To upgrade, change the version and checksums, then run the full test suite.
- If a change affects setup, `init`, `list`, `restore` or the backup layout, update `RECOVERY.md` to match.
