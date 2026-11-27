import path from 'node:path';
import { z } from 'zod';
import { BUNDLED_KOPIA } from './kopia-pin.ts';

const csv = z
  .string()
  .default('')
  .transform((s) => s.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));

const EnvSchema = z.object({
  SERVER_NAME: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, 'lowercase letters, digits and dashes only'),
  KOPIA_PASSWORD: z.string().min(16, 'must be at least 16 characters'),
  KOPIA_BIN: z.string().default(BUNDLED_KOPIA), // installed by `npm ci` (scripts/install-kopia.ts)

  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_ENDPOINT: z.string().optional(), // e.g. <account>.eu.r2.cloudflarestorage.com for EU buckets
  /** Testing only: use a local folder as the repository instead of R2. */
  KOPIA_REPO_PATH: z.string().optional(),

  DATA_DIR: z.string().default('./data'),
  STAGE_DIR: z.string().optional(),

  UI_HOST: z.string().default('127.0.0.1'),
  UI_PORT: z.coerce.number().int().positive().default(8080),
  UI_ALLOWED_HOSTS: csv, // public hostname(s) of the dashboard, e.g. backups-1.example.com

  ACCESS_MAILS: csv,
  CF_ACCESS_TEAM_DOMAIN: z.string().optional(), // e.g. myteam.cloudflareaccess.com
  CF_ACCESS_AUD: z.string().optional(), // Application Audience (AUD) tag
  ACCESS_BYPASS: z.string().optional(), // emergency login token

  TZ: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
});

export type Env = Omit<z.infer<typeof EnvSchema>, 'STAGE_DIR'> & { STAGE_DIR: string };

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new Error('Invalid .env:\n' + parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n'));
  }
  const e = parsed.data;
  const problems: string[] = [];
  if (!e.KOPIA_REPO_PATH) {
    for (const k of ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'] as const) if (!e[k]) problems.push(`${k} is required`);
    if (!e.R2_ACCOUNT_ID && !e.R2_ENDPOINT) problems.push('R2_ACCOUNT_ID (or R2_ENDPOINT) is required');
  }
  if (e.ACCESS_MAILS.length && (!e.CF_ACCESS_TEAM_DOMAIN || !e.CF_ACCESS_AUD)) {
    problems.push('ACCESS_MAILS needs CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD to verify Cloudflare Access logins');
  }
  if (e.ACCESS_BYPASS !== undefined && e.ACCESS_BYPASS.length < 24) problems.push('ACCESS_BYPASS must be at least 24 characters');
  if (problems.length) throw new Error('Invalid .env:\n' + problems.map((p) => `  ${p}`).join('\n'));

  const dataDir = path.resolve(e.DATA_DIR);
  return {
    ...e,
    CF_ACCESS_TEAM_DOMAIN: e.CF_ACCESS_TEAM_DOMAIN?.replace(/^https?:\/\//, '').replace(/\/+$/, ''),
    DATA_DIR: dataDir,
    STAGE_DIR: path.resolve(e.STAGE_DIR ?? path.join(dataDir, 'stage')),
  };
}
