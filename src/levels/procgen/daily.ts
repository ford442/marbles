/**
 * Daily-course seeds. The server derives the day's seed from the UTC date and
 * a secret salt (HMAC-SHA-256, first four bytes, big-endian), generates and
 * verifies the map once, and serves it like a workshop map. Clients never
 * derive ranked dailies themselves: without the salt the seed (and so the
 * course) cannot be predicted before the day starts.
 *
 * `backend/storage/services/daily.py` computes the same value in Python
 * (`tests/test_procgen.js` and `backend/tests/test_daily.py` pin one vector).
 */

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The message HMAC'd for a day. */
export function dailyMessage(date: string): string {
    if (!DATE.test(date)) throw new Error(`daily date must be YYYY-MM-DD, got "${date}"`);
    return `marbles-daily/${date}`;
}

/** The day's 32-bit seed. */
export async function dailySeed(date: string, salt: string): Promise<number> {
    const message = dailyMessage(date);
    if (!salt) throw new Error('daily salt must not be empty');
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
    return (((mac[0] as number) << 24) | ((mac[1] as number) << 16) | ((mac[2] as number) << 8) | (mac[3] as number)) >>> 0;
}

/** Difficulty by weekday (UTC): gentle early in the week, hardest on Sunday. */
export function dailyDifficulty(date: string): 1 | 2 | 3 | 4 | 5 {
    const m = DATE.exec(date);
    if (!m) throw new Error(`daily date must be YYYY-MM-DD, got "${date}"`);
    const dow = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
    return ([5, 2, 2, 3, 3, 4, 4] as const)[dow] as 1 | 2 | 3 | 4 | 5;
}

/** The workshop-style id of a day's map. */
export function dailyMapId(date: string): string {
    return `daily_${dailyMessage(date).slice('marbles-daily/'.length).replace(/-/g, '')}`;
}
