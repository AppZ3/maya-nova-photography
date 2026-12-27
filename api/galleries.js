import crypto from 'node:crypto';
import { put, list, del } from '@vercel/blob';
import { latestPermissions } from './_permissions.js';
import { currentExpiry, expiresAtFrom, saveExpiry } from './_expiry.js';

const RENEW_MONTHS = 3;

const ID_RE = /^[a-f0-9]{16}$/;
const VIDEO_RE = /\.(mp4|m4v|mov|webm)$/;

function unauthorized(res) {
  return res.status(401).json({ error: 'Unauthorized' });
}

function isAdmin(req) {
  const key = req.headers['x-admin-key'];
  return typeof key === 'string' && key.length > 0 && key === process.env.ADMIN_KEY;
}

async function listAll(prefix) {
  const blobs = [];
  let cursor;
  do {
    const page = await list({ prefix, cursor });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return blobs;
}

async function handlePost(req, res) {
  const body = req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }

  const clientName = typeof body.clientName === 'string' ? body.clientName.trim() : '';
  if (!clientName) {
    return res.status(400).json({ error: 'clientName is required' });
  }
  if (clientName.length > 80) {
    return res.status(400).json({ error: 'clientName must be 80 characters or fewer' });
  }

  let months = 3;
  if (body.months !== undefined && body.months !== null && body.months !== '') {
    const m = Number(body.months);
    if (m !== 2 && m !== 3) {
      return res.status(400).json({ error: 'months must be 2 or 3' });
    }
    months = m;
  }

  let pin = null;
  if (body.pin !== undefined && body.pin !== null && body.pin !== '') {
    if (typeof body.pin !== 'string' || !/^\d{4,8}$/.test(body.pin)) {
      return res.status(400).json({ error: 'pin must be 4 to 8 digits' });
    }
    pin = body.pin;
  }

  const id = crypto.randomBytes(8).toString('hex');
  const now = new Date();
  const expires = new Date(now);
  expires.setMonth(expires.getMonth() + months);

  // meta.json lives on a public blob URL, so only a hash of the PIN is stored
  const meta = {
    id,
    clientName,
    pinHash: pin ? crypto.createHash('sha256').update(pin).digest('hex') : null,
    createdAt: now.toISOString(),
    expiresAt: expires.toISOString(),
  };

  await put(`galleries/${id}/meta.json`, JSON.stringify(meta), {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType: 'application/json',
  });

  return res.status(200).json({
    id,
    expiresAt: meta.expiresAt,
    url: `/client.html?g=${id}`,
  });
}

// One gallery's photos, for the admin's add/remove view
async function handleGetOne(id, res) {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid gallery id' });
  }
  const [blobs, permissions] = await Promise.all([listAll(`galleries/${id}/`), latestPermissions(id)]);
  const thumbs = new Map();
  for (const b of blobs) {
    if (b.pathname.startsWith(`galleries/${id}/thumbs/`)) thumbs.set(b.pathname.split('/').pop(), b.url);
  }
  const photos = blobs
    .filter((b) => b.pathname.startsWith(`galleries/${id}/photos/`))
    .sort((a, b) => a.pathname.localeCompare(b.pathname))
    .map((b) => {
      const name = b.pathname.split('/').pop();
      return { name, url: b.url, thumbUrl: thumbs.get(name) || b.url, size: b.size || 0 };
    });
  return res.status(200).json({ photos, permission: permissions.get(id) || null });
}

// Remove chosen photos. Its own method on purpose: DELETE ?id= wipes the whole
// gallery, so a lost request body must never be able to turn into that.
async function handlePatch(req, res) {
  const { id, removePhotos, renew } = req.body && typeof req.body === 'object' ? req.body : {};
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid gallery id' });
  }
  if (renew === true) return handleRenew(id, res);
  if (!Array.isArray(removePhotos) || !removePhotos.length) {
    return res.status(400).json({ error: 'No photos chosen' });
  }
  const names = new Set(removePhotos);
  const blobs = (await listAll(`galleries/${id}/`)).filter((b) => {
    const [, , folder, name] = b.pathname.split('/');
    return (folder === 'photos' || folder === 'thumbs') && names.has(name);
  });
  if (blobs.length) await del(blobs.map((b) => b.url));
  return res.status(200).json({ removed: blobs.filter((b) => b.pathname.split('/')[2] === 'photos').length });
}

// Give a gallery a fresh 3 months from today. Same link, same photos, same PIN.
async function handleRenew(id, res) {
  const metaPath = `galleries/${id}/meta.json`;
  const metaBlob = (await list({ prefix: metaPath, limit: 1 })).blobs.find((b) => b.pathname === metaPath);
  if (!metaBlob) return res.status(404).json({ error: 'This gallery no longer exists' });
  const resp = await fetch(metaBlob.url);
  if (!resp.ok) throw new Error(`meta unreadable: ${resp.status}`);
  const meta = await resp.json();

  const expires = new Date();
  expires.setMonth(expires.getMonth() + RENEW_MONTHS);
  await saveExpiry(id, expires);
  return res.status(200).json({ expiresAt: await currentExpiry(meta) });
}

async function handleGet(req, res) {
  if (req.query?.id !== undefined) return handleGetOne(req.query.id, res);

  const [all, permissions] = await Promise.all([listAll('galleries/'), latestPermissions()]);
  const metaBlobs = all.filter((b) => /^galleries\/[a-f0-9]{16}\/meta\.json$/.test(b.pathname));
  const now = Date.now();

  const galleries = await Promise.all(
    metaBlobs.map(async (blob) => {
      const id = blob.pathname.split('/')[1];
      let meta;
      try {
        const resp = await fetch(blob.url);
        if (!resp.ok) return null;
        meta = await resp.json();
      } catch {
        return null;
      }

      const expiresAt = expiresAtFrom(meta, all);
      const photoPrefix = `galleries/${id}/photos/`;
      const permission = permissions.get(id) || null;
      const allowed = new Set(permission ? permission.photos : []);
      let allowedCount = 0;
      let photoCount = 0; // everything in the gallery, videos included
      let videoCount = 0;
      let totalBytes = 0;
      for (const b of all) {
        if (b.pathname.startsWith(photoPrefix)) {
          photoCount += 1;
          if (VIDEO_RE.test(b.pathname)) videoCount += 1;
          if (allowed.has(b.pathname.split('/').pop())) allowedCount += 1;
          totalBytes += b.size || 0;
        }
      }

      return {
        id,
        clientName: meta.clientName,
        createdAt: meta.createdAt,
        expiresAt,
        expired: now > new Date(expiresAt).getTime(),
        pinProtected: Boolean(meta.pinHash),
        photoCount,
        videoCount,
        allowedCount,
        permission: permission && { choice: permission.choice, answeredAt: permission.answeredAt },
        totalBytes,
        url: `/client.html?g=${id}`,
      };
    })
  );

  const result = galleries
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  // Answers whose gallery has expired or been deleted: the record is all that is left
  const open = new Set(result.map((g) => g.id));
  const pastPermissions = [...permissions.values()]
    .filter((p) => !open.has(p.galleryId))
    .sort((a, b) => b.answeredAt.localeCompare(a.answeredAt));

  return res.status(200).json({ galleries: result, pastPermissions });
}

async function handleDelete(req, res) {
  const id = req.query?.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid gallery id' });
  }

  const blobs = await listAll(`galleries/${id}/`);
  if (blobs.length > 0) {
    await del(blobs.map((b) => b.url));
  }

  return res.status(200).json({ deleted: blobs.length });
}

export default async function handler(req, res) {
  if (!isAdmin(req)) return unauthorized(res);

  try {
    if (req.method === 'POST') return await handlePost(req, res);
    if (req.method === 'GET') return await handleGet(req, res);
    if (req.method === 'PATCH') return await handlePatch(req, res);
    if (req.method === 'DELETE') return await handleDelete(req, res);
    res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('galleries error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
