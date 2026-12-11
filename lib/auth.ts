import type { VercelRequest, VercelResponse } from '@vercel/node';

// ─── Request authentication ───────────────────────────────────────────────────
//
// CATALOG_API_KEY is sent by the mobile app on every read, in `x-api-key`.
// This deployment is read-only: the catalog sync runs on the home server
// (sync-service/), which writes to the database directly.

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

/** Guards the read endpoints. Returns false (and sends 401) when the key is bad. */
export function requireApiKey(req: VercelRequest, res: VercelResponse): boolean {
  const expected = process.env.CATALOG_API_KEY;
  const provided = (req.headers['x-api-key'] as string) || '';
  if (!expected || !provided || !timingSafeEqual(provided, expected)) {
    res.status(401).json({ error: 'unauthorized' });
    return false;
  }
  return true;
}
