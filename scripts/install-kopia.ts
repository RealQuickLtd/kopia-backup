#!/usr/bin/env node
/**
 * Downloads the pinned kopia release from GitHub into <app>/bin/kopia and checks its SHA-256.
 * Runs automatically after `npm ci` / `npm install`; safe to run again (skips if already correct).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUNDLED_KOPIA, KOPIA_SHA256, KOPIA_VERSION, kopiaDownloadUrl } from '../src/kopia-pin.ts';

function installedVersion(): string | null {
  try {
    return execFileSync(BUNDLED_KOPIA, ['--version'], { encoding: 'utf8' }).trim().split(/\s+/)[0] ?? null;
  } catch {
    return null;
  }
}

async function main() {
  if (process.platform !== 'linux') throw new Error(`only Linux is supported (this is ${process.platform})`);
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : null;
  if (!arch) throw new Error(`unsupported CPU architecture: ${process.arch}`);

  if (installedVersion() === KOPIA_VERSION) {
    console.log(`kopia ${KOPIA_VERSION} already installed at ${BUNDLED_KOPIA}`);
    return;
  }

  const url = kopiaDownloadUrl(arch);
  console.log(`downloading kopia ${KOPIA_VERSION} (${arch}) from GitHub…`);
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(5 * 60_000) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  const tarball = Buffer.from(await res.arrayBuffer());

  const sha = createHash('sha256').update(tarball).digest('hex');
  if (sha !== KOPIA_SHA256[arch]) {
    throw new Error(`checksum mismatch for ${url}\n  expected ${KOPIA_SHA256[arch]}\n  got      ${sha}\nrefusing to install`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopia-install-'));
  try {
    const file = path.join(tmp, 'kopia.tar.gz');
    fs.writeFileSync(file, tarball);
    execFileSync('tar', ['-xzf', file, '-C', tmp, '--no-same-owner']);
    const extracted = path.join(tmp, `kopia-${KOPIA_VERSION}-linux-${arch}`, 'kopia');
    if (!fs.existsSync(extracted)) throw new Error('kopia binary not found in the release archive');
    fs.mkdirSync(path.dirname(BUNDLED_KOPIA), { recursive: true });
    // Copy next to the target, then rename: never leaves a half-written binary behind.
    const staging = `${BUNDLED_KOPIA}.new`;
    fs.copyFileSync(extracted, staging);
    fs.chmodSync(staging, 0o755);
    fs.renameSync(staging, BUNDLED_KOPIA);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const v = installedVersion();
  if (v !== KOPIA_VERSION) throw new Error(`installed binary reports version ${v}, expected ${KOPIA_VERSION}`);
  console.log(`kopia ${KOPIA_VERSION} installed at ${BUNDLED_KOPIA} (sha256 verified)`);
}

main().catch((err) => {
  console.error(`kopia install failed: ${(err as Error).message}`);
  process.exit(1);
});
