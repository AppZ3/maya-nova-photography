// Renewed link expiries: galleries/{id}/expiry/{renewedAt}-{expiresAt}.json (ms)
// meta.json never changes after create (the Blob CDN would serve the old copy),
// so each renewal is a new blob and the dates live in its NAME: list() is always
// fresh and nothing has to be fetched. The latest date wins, so a renewal can
// only ever extend. (Leading underscore = not a route.)
import { list, put } from '@vercel/blob';

const NAME_RE = /^galleries\/([a-f0-9]{16})\/expiry\/\d{13}-(\d{13})\.json$/;

// blobs may cover many galleries; only this one's renewals count
export function expiresAtFrom(meta, blobs) {
  let latest = new Date(meta.expiresAt).getTime();
  for (const b of blobs) {
    const m = NAME_RE.exec(b.pathname);
    if (m && m[1] === meta.id) latest = Math.max(latest, Number(m[2]));
  }
  return new Date(latest).toISOString();
}

export async function currentExpiry(meta) {
  const blobs = [];
  let cursor;
  do {
    const page = await list({ prefix: `galleries/${meta.id}/expiry/`, cursor });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return expiresAtFrom(meta, blobs);
}

export async function saveExpiry(id, expires) {
  const now = Date.now();
  await put(`galleries/${id}/expiry/${now}-${expires.getTime()}.json`, JSON.stringify({ renewedAt: new Date(now).toISOString(), expiresAt: expires.toISOString() }), {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType: 'application/json',
  });
}
