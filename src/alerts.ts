import type { Env } from './env.ts';

export type AlertLevel = 'error' | 'warning';

/** Best-effort notification; never throws. Returns false if sending failed, null if Telegram isn't configured. */
export async function sendAlert(env: Env, level: AlertLevel, title: string, lines: string[] = []): Promise<boolean | null> {
  const icon = level === 'error' ? '🔴' : '🟡';
  const body = lines.slice(0, 12).map((l) => `• ${l}`).join('\n');
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return null;
  return post(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    chat_id: env.TELEGRAM_CHAT_ID,
    text: `${icon} [${env.SERVER_NAME}] ${title}\n${body}`.slice(0, 4000),
    disable_web_page_preview: true,
  });
}

async function post(url: string, body: unknown, type = 'application/json'): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': type },
      body: typeof body === 'string' ? body.slice(0, 10_000) : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return true;
    const detail = await res.text().catch(() => '');
    console.error(`warn  alert to ${hostOf(url)} failed: HTTP ${res.status} ${detail.slice(0, 200)}`);
  } catch (err) {
    console.error(`warn  alert to ${hostOf(url)} failed: ${(err as Error).message}`);
  }
  return false;
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}
