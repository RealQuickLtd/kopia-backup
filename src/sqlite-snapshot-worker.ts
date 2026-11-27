/**
 * Runs in its own process (VACUUM INTO is synchronous and can take a while on big databases,
 * which must not freeze the dashboard). Usage: <source.db> <destination.db>
 *
 * Rules: never modify the live database or leave files next to it.
 *  - Read-only connections only: a read-write connection checkpoints a WAL database on close.
 *  - A WAL database without a -wal file has no connections. Opening it, even read-only, would create
 *    -wal/-shm next to it, so it is copied privately first (and the copy is checked for changes).
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [srcArg, destArg] = process.argv.slice(2);
if (!srcArg || !destArg) {
  console.error('usage: sqlite-snapshot-worker <source> <destination>');
  process.exit(2);
}
const src: string = srcArg;
const dest: string = destArg;

function isWalMode(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(20);
    fs.readSync(fd, header, 0, 20, 0);
    return header[18] === 2 && header[19] === 2;
  } finally {
    fs.closeSync(fd);
  }
}

const sameFile = (a: fs.Stats, b: fs.Stats) => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

/** A private, verified-unchanged copy of an idle WAL database, or null if it changed meanwhile. */
function privateCopyOfIdleWalDb(): string | null {
  if (fs.existsSync(`${src}-wal`) || fs.existsSync(`${src}-shm`)) return null;
  const tmp = `${dest}.idle-src`;
  const before = fs.statSync(src);
  fs.copyFileSync(src, tmp);
  const after = fs.statSync(src);
  if (!fs.existsSync(`${src}-wal`) && sameFile(before, after)) return tmp;
  fs.rmSync(tmp, { force: true }); // the app woke up while we copied: use the live path instead
  return null;
}

function removeWithCompanions(file: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true });
}

try {
  const wal = isWalMode(src);
  const privateCopy = wal ? privateCopyOfIdleWalDb() : null;
  try {
    // The private copy is ours, so a normal connection is fine there.
    const db = privateCopy ? new DatabaseSync(privateCopy) : new DatabaseSync(src, { readOnly: true, timeout: 60_000 });
    // One consistent read transaction: every committed write, including those still in the -wal file.
    db.prepare('VACUUM INTO ?').run(dest);
    db.close();
  } finally {
    if (privateCopy) removeWithCompanions(privateCopy);
  }
  if (wal) {
    // VACUUM INTO writes a rollback-journal database; keep the original's WAL mode.
    const copy = new DatabaseSync(dest);
    copy.exec('PRAGMA journal_mode=WAL');
    copy.close();
  }
  process.stdout.write(wal ? 'wal' : 'rollback');
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
