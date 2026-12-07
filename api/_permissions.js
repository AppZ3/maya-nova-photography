// Posting permission records: permissions/{galleryId}/{ts}-{rand}.json
// Deliberately OUTSIDE galleries/ so the expiry cron and gallery delete never
// touch them: Maya keeps the proof after the photos are gone. Every answer is a
// new blob (a history); the newest one counts. (Leading underscore = not a route.)
import { list } from '@vercel/blob';

export const PERMISSIONS = 'permissions/';

export async function listAll(prefix) {
  const blobs = [];
  let cursor;
  do {
    const page = await list({ prefix, cursor });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return blobs;
}

// Map of galleryId -> newest record. Pass an id to read one gallery only.
// A record that exists but can't be read THROWS: falling back to an older
// answer could show a "yes" the client has since withdrawn.
export async function latestPermissions(id) {
  const blobs = await listAll(id ? `${PERMISSIONS}${id}/` : PERMISSIONS);
  const newest = new Map();
  for (const b of blobs) {
    const gid = b.pathname.split('/')[1];
    const cur = newest.get(gid);
    if (!cur || b.pathname > cur.pathname) newest.set(gid, b);
  }
  const out = new Map();
  await Promise.all(
    [...newest].map(async ([gid, b]) => {
      const r = await fetch(b.url);
      if (!r.ok) throw new Error(`permission record unreadable: ${r.status}`);
      out.set(gid, await r.json());
    })
  );
  return out;
}
