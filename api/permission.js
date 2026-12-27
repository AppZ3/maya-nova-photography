// A client's answer to "may Maya share your photos online?" for one gallery.
// POST { id, pin?, choice: 'all'|'some'|'none', photos?: [name] }  (public, same gate as the gallery)
import crypto from 'node:crypto';
import { put, list } from '@vercel/blob';
import { PERMISSIONS, listAll } from './_permissions.js';
import { currentExpiry } from './_expiry.js';

const ID_RE = /^[a-f0-9]{16}$/;
const MAX_ANSWERS = 100;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { id, pin, choice, photos } = req.body && typeof req.body === 'object' ? req.body : {};
  if (typeof id !== 'string' || !ID_RE.test(id)) return res.status(400).json({ error: 'Invalid gallery id' });
  if (!['all', 'some', 'none'].includes(choice)) return res.status(400).json({ error: 'Please choose an option.' });

  try {
    const metaPath = `galleries/${id}/meta.json`;
    const metaBlob = (await list({ prefix: metaPath, limit: 1 })).blobs.find((b) => b.pathname === metaPath);
    const metaResp = metaBlob && (await fetch(metaBlob.url));
    if (!metaResp || !metaResp.ok) return res.status(404).json({ error: 'Gallery not found' });
    const meta = await metaResp.json();
    if (Date.now() > new Date(await currentExpiry(meta)).getTime()) return res.status(410).json({ error: 'This gallery has expired.' });
    if (meta.pinHash) {
      const hash = typeof pin === 'string' ? crypto.createHash('sha256').update(pin).digest('hex') : '';
      if (hash !== meta.pinHash) return res.status(401).json({ error: 'PIN required' });
    }

    const [photoBlobs, previous] = await Promise.all([
      listAll(`galleries/${id}/photos/`),
      listAll(`${PERMISSIONS}${id}/`),
    ]);
    if (previous.length >= MAX_ANSWERS) {
      return res.status(429).json({ error: 'Too many changes. Please email Maya instead.' });
    }

    const names = photoBlobs.map((b) => b.pathname.split('/').pop()).sort();
    let allowed = [];
    if (choice !== 'none') {
      // Both lists come from what the client had on screen, so a photo added
      // since they loaded the page is never swept into a "yes".
      const picked = new Set(Array.isArray(photos) ? photos : []);
      allowed = names.filter((n) => picked.has(n));
      if (!allowed.length) return res.status(400).json({ error: 'Please choose at least one photo.' });
    }

    const now = Date.now();
    const record = {
      galleryId: id,
      clientName: meta.clientName,
      choice,
      photos: allowed,
      photoCount: names.length,
      answeredAt: new Date(now).toISOString(),
    };
    await put(`${PERMISSIONS}${id}/${now}-${crypto.randomBytes(8).toString('hex')}.json`, JSON.stringify(record), {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: 'application/json',
    });
    return res.status(200).json({ permission: record });
  } catch (err) {
    console.error('permission error:', err);
    return res.status(500).json({ error: 'Could not save your answer. Please try again.' });
  }
}
