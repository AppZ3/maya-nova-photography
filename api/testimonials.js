// Client testimonials. Each submission is its own immutable blob, so nothing is
// ever overwritten and the Blob CDN cache can't serve a stale list:
//   testimonials/items/{ts}-{ipHash}-{rand}.json   one published testimonial
//   testimonials/hidden/{id}.json                  marker: a testimonials.json entry was removed
// GET is public (the site reads it), POST is public (the form), DELETE needs x-admin-key.
import crypto from 'node:crypto';
import { put, list, del } from '@vercel/blob';

const ITEMS = 'testimonials/items/';
const HIDDEN = 'testimonials/hidden/';
const ITEM_ID_RE = /^\d{13}-[a-f0-9]{10}-[a-f0-9]{12}$/;
const STATIC_ID_RE = /^site-[a-z0-9-]{1,40}$/;
const NAME_MAX = 60;
const QUOTE_MIN = 10;
const QUOTE_MAX = 600;
const HOUR = 3600 * 1000;
const PER_PERSON_PER_HOUR = 3;
const TOTAL_PER_DAY = 25;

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

const idOf = (blob, prefix) => blob.pathname.slice(prefix.length).replace(/\.json$/, '');

function clean(value, keepLines) {
  if (typeof value !== 'string') return '';
  const s = value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
  return (keepLines ? s.replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ')).trim();
}

async function handleGet(res) {
  const [items, hidden] = await Promise.all([listAll(ITEMS), listAll(HIDDEN)]);
  const testimonials = await Promise.all(
    items.map(async (b) => {
      try {
        const r = await fetch(b.url);
        if (!r.ok) return null;
        const t = await r.json();
        return { id: idOf(b, ITEMS), name: t.name, quote: t.quote, createdAt: t.createdAt };
      } catch {
        return null;
      }
    })
  );
  return res.status(200).json({
    testimonials: testimonials.filter(Boolean).sort((a, b) => b.id.localeCompare(a.id)),
    hidden: hidden.map((b) => idOf(b, HIDDEN)),
  });
}

async function handlePost(req, res) {
  const body = req.body;
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Invalid request' });

  // Honeypot: people never see this field. Look successful, store nothing.
  if (body.website) return res.status(200).json({ ok: true });

  const name = clean(body.name, false);
  const quote = clean(body.quote, true);
  if (!name) return res.status(400).json({ error: 'Please add your name.' });
  if (name.length > NAME_MAX) return res.status(400).json({ error: `Please keep your name under ${NAME_MAX} characters.` });
  if (quote.length < QUOTE_MIN) return res.status(400).json({ error: 'Please write a few more words.' });
  if (quote.length > QUOTE_MAX) return res.status(400).json({ error: `Please keep it under ${QUOTE_MAX} characters.` });
  if (/https?:|www\.|<\s*a\b|\[url/i.test(name + ' ' + quote)) {
    return res.status(400).json({ error: 'Please leave out web links.' });
  }

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const ipHash = crypto
    .createHmac('sha256', process.env.ADMIN_KEY || 'mnp')
    .update(ip)
    .digest('hex')
    .slice(0, 10);

  const now = Date.now();
  const recent = (await listAll(ITEMS)).map((b) => idOf(b, ITEMS).split('-'));
  const mine = recent.filter(([ts, who]) => who === ipHash && now - Number(ts) < HOUR).length;
  const today = recent.filter(([ts]) => now - Number(ts) < 24 * HOUR).length;
  if (mine >= PER_PERSON_PER_HOUR || today >= TOTAL_PER_DAY) {
    return res.status(429).json({ error: 'Too many submissions just now. Please try again later.' });
  }

  const id = `${now}-${ipHash}-${crypto.randomBytes(6).toString('hex')}`;
  await put(`${ITEMS}${id}.json`, JSON.stringify({ name, quote, createdAt: new Date(now).toISOString() }), {
    access: 'public',
    addRandomSuffix: false,
    allowOverwrite: false,
    contentType: 'application/json',
  });
  return res.status(200).json({ ok: true });
}

async function handleDelete(req, res) {
  const key = req.headers['x-admin-key'];
  if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const id = String(req.query?.id || '');
  if (ITEM_ID_RE.test(id)) {
    const blob = (await listAll(`${ITEMS}${id}`)).find((b) => idOf(b, ITEMS) === id);
    if (blob) await del(blob.url);
    return res.status(200).json({ ok: true });
  }
  if (STATIC_ID_RE.test(id)) {
    await put(`${HIDDEN}${id}.json`, '{}', {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'application/json',
    });
    return res.status(200).json({ ok: true });
  }
  return res.status(400).json({ error: 'Invalid testimonial id' });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') return await handleGet(res);
    if (req.method === 'POST') return await handlePost(req, res);
    if (req.method === 'DELETE') return await handleDelete(req, res);
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('testimonials error:', err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}
