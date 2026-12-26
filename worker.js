// Favorite - Cloudflare Worker (Telegram webhook + Mini App API + Admin + Ads + Broadcast)
// Secrets: BOT_TOKEN, WEBHOOK_SECRET   Vars: ADMIN_USERNAME, APP_URL, BOT_USERNAME, BROADCAST_BATCH
const enc = new TextEncoder();
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
// finds the R2 bucket binding whatever name it was given (VIDEOS is the default)
const R2 = env => env.VIDEOS || Object.values(env).find(v => v && typeof v === 'object' && typeof v.createMultipartUpload === 'function');
const POSTERS = ['admin', 'admin2', 'super_admin'];
const A2 = { users: ['tg_id', 'is_banned', 'is_verified', 'hide_available', 'role'], applications: ['id', 'status'], banners: ['id', 'page', 'image', 'link', 'sort_order', 'is_active'] }; // what a second admin may change (backend enforced)
const A2_AREAS = ['users', 'applications', 'broadcast', 'banners'];
const now = () => Math.floor(Date.now() / 1000);
const day = () => new Date().toISOString().slice(0, 10);
const tg = (env, m, b) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

// ---------- settings cache (60s) ----------
let SC = { t: 0, v: {} };
async function settings(env) {
  if (Date.now() - SC.t < 60000) return SC.v;
  const r = await env.DB.prepare('SELECT key,value FROM settings').all();
  SC = { t: Date.now(), v: Object.fromEntries(r.results.map(x => [x.key, x.value])) };
  return SC.v;
}

// ---------- Telegram initData verification ----------
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
const hex = u => [...u].map(b => b.toString(16).padStart(2, '0')).join('');
const auth = (req, env) => authRaw(req.headers.get('x-init-data') || '', env);
async function authRaw(raw, env) {
  const p = new URLSearchParams(raw);
  const h = p.get('hash'); p.delete('hash');
  if (!h) return null;
  const s = [...p.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => k + '=' + v).join('\n');
  const sk = await hmac(enc.encode('WebAppData'), env.BOT_TOKEN);
  if (hex(await hmac(sk, s)) !== h) return null;
  if (now() - Number(p.get('auth_date')) > 86400) return null;
  try { return JSON.parse(p.get('user')); } catch { return null; }
}

// ---------- users ----------
async function getUser(env, ctx, u) {
  const uname = (u.username || '').toLowerCase();
  const isAdmin = !!uname && uname === (env.ADMIN_USERNAME || '').replace('@', '').toLowerCase();
  let me = await env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(u.id).first();
  const t = now();
  if (!me || t - (me.last_seen || 0) > 600 || (isAdmin && me.role !== 'admin')) {
    await env.DB.prepare(`INSERT INTO users(tg_id,username,full_name,photo,last_seen,role) VALUES(?1,?2,?3,?4,?5,?6)
      ON CONFLICT(tg_id) DO UPDATE SET username=?2,last_seen=?5,role=CASE WHEN ?6='admin' THEN 'admin' ELSE role END`)
      .bind(u.id, u.username || null, [u.first_name, u.last_name].filter(Boolean).join(' '), u.photo_url || null, t, isAdmin ? 'admin' : 'user').run();
    if (!me) ctx.waitUntil(bump(env, 'new_users'));
    me = await env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(u.id).first();
  }
  return me;
}
async function bump(env, col) {
  if (!['requests', 'new_users', 'errors'].includes(col)) return;
  await env.DB.prepare(`INSERT INTO usage_daily(day,${col}) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET ${col}=${col}+1`).bind(day()).run();
}

// ---------- rate limit (per isolate, best effort) ----------
const RL = new Map();
function rl(id, S, isPost) {
  const t = Date.now(); const r = RL.get(id) || { l: 0, c: 0, h: t };
  if (t - r.h > 36e5) { r.h = t; r.c = 0; }
  if (r.c >= (+S.rate_limit_per_hour || 100)) return false;
  if (isPost && t - r.l < (+S.rate_limit_gap_seconds || 1) * 1000) return false;
  r.l = t; r.c++; RL.set(id, r); return true;
}

// ---------- ads ----------
async function pickAds(env, ctx, place, n = 3) {
  const t = now();
  const r = (await env.DB.prepare(`SELECT a.id,a.title,a.text,a.image,a.button_text,a.every_n,a.placement,a.show_seconds,a.kind,a.button2_text,a.cooldown_min FROM ads a
    LEFT JOIN ad_companies c ON c.id=a.company_id
    WHERE a.is_active=1 AND (c.id IS NULL OR c.is_active=1) AND a.placement=?1
    AND (a.start_at IS NULL OR a.start_at<=?2) AND (a.end_at IS NULL OR a.end_at>?2)
    AND (a.max_impressions IS NULL OR a.impressions<a.max_impressions)
    ORDER BY a.priority DESC, RANDOM() LIMIT ?3`).bind(place, t, n).all()).results;
  if (r.length) ctx.waitUntil(env.DB.batch(r.flatMap(a => [
    env.DB.prepare('UPDATE ads SET impressions=impressions+1 WHERE id=?').bind(a.id),
    env.DB.prepare('INSERT INTO ad_stats(ad_id,day,impressions) VALUES(?,?,1) ON CONFLICT(ad_id,day) DO UPDATE SET impressions=impressions+1').bind(a.id, day())])));
  return r;
}

// ---------- admin generic CRUD ----------
const TABLES = ['settings', 'nav_items', 'users', 'posts', 'comments', 'applications', 'form_fields', 'banners', 'ad_companies', 'ads', 'broadcasts', 'admin_log', 'channels'];
const PK = { settings: 'key', users: 'tg_id' };
const COLS = {};
const cols = async (env, t) => COLS[t] ||= (await env.DB.prepare(`PRAGMA table_info(${t})`).all()).results.map(c => c.name);

// ---------- media storage: files stay in a private storage channel so they never expire ----------
const storeId = (env, S) => String(S.storage_chat_id || env.STORAGE_CHAT_ID || '').trim();
async function sendMedia(env, S, me, method, field, blob, name, extra = {}) { // storage channel first, then the poster's own chat; the message is never deleted
  for (const cid of [storeId(env, S), String(me.tg_id)].filter(Boolean)) {
    const fd = new FormData(); fd.append('chat_id', cid); for (const k in extra) fd.append(k, extra[k]); fd.append(field, blob, name);
    const r = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', body: fd })).json().catch(() => null);
    if (r && r.ok) return r;
  }
  return null;
}
// ---------- chat helpers ----------
const navList = (n, S) => { if (S.chat_enabled !== '1') return n; n = n.filter(x => x.key !== 'bcmb' && x.key !== 'chat'); n.splice(Math.floor(n.length / 2), 0, { key: 'chat', label: S.chat_nav_label || 'Chat', icon: S.chat_nav_icon || '💬' }); return n; };
const RC = new Map(), LSW = new Map();
function chatRL(id) { const t = Date.now(), r = RC.get(id) || { l: 0, w: [] }; r.w = r.w.filter(x => t - x < 60000); if (t - r.l < 700 || r.w.length >= 25) return false; r.l = t; r.w.push(t); RC.set(id, r); return true; }
async function chatCtx(env, me, id) { // who can read / write / manage a chat
  const c = id ? await env.DB.prepare('SELECT * FROM chats WHERE id=?').bind(id).first() : null; if (!c) return null;
  const m = await env.DB.prepare('SELECT role FROM chat_members WHERE chat_id=? AND user_id=?').bind(id, me.tg_id).first();
  const adm = me.role === 'admin', mem = !!m && ['member', 'admin', 'owner'].includes(m.role), own = c.owner_id === me.tg_id || m?.role === 'owner', gadm = m?.role === 'admin';
  let read, post, manage = false;
  if (c.kind === 'public') { read = true; post = adm || !c.locked; manage = adm; }
  else if (c.kind === 'announce') { read = true; post = false; manage = adm; } // notice board: only broadcasts from the admin panel
  else if (c.kind === 'support') { read = post = adm || c.owner_id === me.tg_id; }
  else if (c.kind === 'group') { read = adm || mem; post = adm || (mem && (!c.locked || own || gadm)); manage = adm || own; }
  else { read = post = mem; } // dm: only the two people
  return { c, mem, own, gadm, read, post, manage, canedit: manage || (c.kind === 'group' && (gadm || (mem && !!c.edit_info))) };
}

const brandName = (S, env) => { const t = String(S.watermark_text || '').trim(); return t === '-' ? '' : (t || (env.BOT_USERNAME ? '@' + cleanName(env.BOT_USERNAME) : '')); };
// which countries may use the app/bot: empty list = every country
const countryOk = (u, S) => { const al = String(S.allowed_countries || '').split(',').map(x => x.trim()).filter(Boolean); return !al.length || u.role === 'admin' || (!!u.country && al.includes(u.country)); };
// ---------- API ----------
async function api(req, env, ctx, p, q) {
  const gu = await auth(req, env);
  if (!gu) return J({ error: 'auth' }, 401);
  const me = await getUser(env, ctx, gu);
  if (me.is_banned) return J({ error: 'banned' }, 403);
  if (me.role === 'admin2' && me.admin_disabled) me.role = 'user'; // second admin access switched off
  const S = await settings(env);
  if (!countryOk(me, S) && !['/api/bootstrap', '/api/me', '/api/me/update', '/api/upload', '/api/page'].includes(p)) return J({ error: 'country' }, 403); // this country is not allowed (yet)
  const admin = me.role === 'admin';
  const post = req.method === 'POST';
  if (p === '/api/vtg' && post) { // video sent straight to Telegram from the app (no R2 needed, up to 49 MB); the chat copy is deleted
    if (!POSTERS.includes(me.role)) return J({ error: 'forbidden' }, 403);
    const qm = await quotaMsg(env, me, S); if (qm) return J({ error: 'limit', msg: qm }, 403);
    const buf = await req.arrayBuffer(); if (buf.byteLength > 49e6) return J({ error: 'big' }, 413);
    const r = await sendMedia(env, S, me, 'sendVideo', 'video', new Blob([buf], { type: 'video/mp4' }), 'video.mp4', { supports_streaming: 'true' });
    if (!r) return J({ error: 'tg' }, 502);
    const v = r.result.video || r.result.document || {};
    return J(await createPost(env, me, S, { type: 'video', is_available: q.get('avail') === '1', file_id: v.file_id, thumb_id: (v.thumbnail || v.thumb)?.file_id || null, duration: v.duration, caption: q.get('caption'), phone: String(q.get('phone') || '').slice(0, 40), country: q.get('country'), location: String(q.get('location') || '').slice(0, 80) }));
  }
  if (p.startsWith('/api/vup/')) { // chunked video upload to R2 (any size); parts are not rate limited
    if (!R2(env)) return J({ error: 'no_r2' }, 501);
    if (!POSTERS.includes(me.role)) return J({ error: 'forbidden' }, 403);
    if (p === '/api/vup/init') { const key = 'v/' + crypto.randomUUID().replace(/-/g, '') + '.mp4'; const mp = await R2(env).createMultipartUpload(key, { httpMetadata: { contentType: 'video/mp4' } }); return J({ key, uploadId: mp.uploadId }); }
    const key = q.get('key') || ''; if (!/^v\/[a-f0-9]+\.mp4$/.test(key)) return J({ error: 'bad' }, 400);
    const mp = R2(env).resumeMultipartUpload(key, q.get('uploadId'));
    if (p === '/api/vup/part') { const part = await mp.uploadPart(+q.get('n'), await req.arrayBuffer()); return J({ etag: part.etag }); }
    if (p === '/api/vup/done') { await mp.complete((await req.json()).parts); return J({ ok: 1 }); }
  }
  if (!admin && p !== '/api/view' && !p.startsWith('/api/chat/') && !rl(me.tg_id, S, post)) return J({ error: 'slow' }, 429); // chat has its own limiter
  if (p !== '/api/chat/msgs' && p !== '/api/chat/summary') ctx.waitUntil(bump(env, 'requests'));
  const B = post ? await req.json().catch(() => ({})) : {};
  const D = env.DB, t = now();

  if (p === '/api/bootstrap') {
    const [nav, ban, f, un] = await D.batch([
      D.prepare('SELECT key,label,icon FROM nav_items WHERE is_active=1 ORDER BY sort_order'),
      D.prepare('SELECT id,page,image,link FROM banners WHERE is_active=1 ORDER BY sort_order'),
      D.prepare('SELECT * FROM form_fields WHERE is_active=1 ORDER BY sort_order'),
      D.prepare('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND is_read=0').bind(me.tg_id)]);
    const { privacy_policy, terms, ...pub } = S;
    return J({ settings: pub, nav: navList(nav.results, S), country_ok: countryOk(me, S), brand: brandName(S, env), banners: ban.results, fields: f.results, me, bot: cleanName(env.BOT_USERNAME), unread: un.results[0].n, r2: !!R2(env), quota: me.role === 'super_admin' ? await quotaInfo(env, me, S) : null });
  }
  if (p === '/api/page') return J({ text: ['privacy_policy', 'terms'].includes(q.get('k')) ? S[q.get('k')] : '' });

  if (p === '/api/feed') {
    const tab = q.get('tab') || 'home', pg = Math.max(0, +q.get('page') || 0), L = Math.min(+q.get('limit') || 12, 24);
    const seed = ((+q.get('seed') || 7) * 2 + 1) % 10007, nh = (+S.new_badge_hours || 24) * 3600;
    let w = 'p.is_deleted=0 AND u.is_banned=0', o = `(p.id*${seed})%10007`;
    if (tab === 'new') w += ` AND p.type='video' AND p.created_at>${t - nh}`; // New = videos from the last hours (random order)
    if (tab === 'home' || tab === 'popular' || tab === 'latest') w += " AND p.type IN ('video','photo')"; // Home = videos + photos (random order)
    if (tab === 'available') w += ' AND p.is_available=1 AND u.hide_available=0'; // Available = photo / description posts
    if (tab === 'latest') o = 'p.created_at DESC';
    if (tab === 'popular') o = 'p.views DESC, p.id DESC';
    const args = [me.tg_id];
    if (q.get('country')) w += ` AND u.country=?${args.push(q.get('country'))}`;
    if (q.get('gender')) w += ` AND u.gender=?${args.push(q.get('gender'))}`;
    if (q.get('id')) w += ` AND p.id=?${args.push(+q.get('id'))}`;
    if (q.get('s')) { const n = args.push('%' + q.get('s').slice(0, 40) + '%'); w += ` AND (p.caption LIKE ?${n} OR u.full_name LIKE ?${n} OR u.username LIKE ?${n} OR u.city LIKE ?${n} OR u.country LIKE ?${n})`; }
    const rows = (await D.prepare(`SELECT p.id,p.author_id,p.type,p.caption,p.duration,p.views,p.likes_count,p.comments_count,p.shares_count,p.created_at,p.phone,p.location,p.country pcountry,(CASE WHEN p.extra IS NULL THEN 0 ELSE json_array_length(p.extra) END) imgs,
      u.full_name,u.username,u.photo,u.country,u.state,u.city,u.gender,u.is_private,u.is_verified,u.extra,u.role,u.age,
      EXISTS(SELECT 1 FROM likes l WHERE l.post_id=p.id AND l.user_id=?1) liked,
      EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=?1 AND f.following_id=p.author_id) following
      FROM posts p JOIN users u ON u.tg_id=p.author_id WHERE ${w} ORDER BY ${o} LIMIT ${L} OFFSET ${pg * L}`).bind(...args).all()).results;
    const items = rows.map(r => {
      const hide = r.is_private && r.author_id !== me.tg_id && !admin; // private: hide the poster's details
      const o = { ...r, is_new: r.created_at > t - nh, private: !!r.is_private };
      if (hide) { o.username = null; o.state = null; o.city = null; o.extra = null; o.photo = null; o.full_name = 'Private'; o.author_id = null; }
      return o;
    });
    const ads = q.get('limit') ? [] : await pickAds(env, ctx, 'feed', 2);
    if (ads.length) { let n = ads[0].every_n || 4, i = n, k = 0; while (i <= items.length && k < ads.length) { items.splice(i, 0, { ad: ads[k++] }); i += n + 1; } }
    return J({ items, next: rows.length === L ? pg + 1 : null });
  }
  if (p === '/api/ads') return J({ ads: await pickAds(env, ctx, q.get('place') || 'banner', 1) });
  if (p === '/api/ad/click' && post) {
    const a = await D.prepare('SELECT link FROM ads WHERE id=?').bind(B.id).first();
    if (a) ctx.waitUntil(D.batch([D.prepare('UPDATE ads SET clicks=clicks+1 WHERE id=?').bind(B.id),
      D.prepare('INSERT INTO ad_stats(ad_id,day,clicks) VALUES(?,?,1) ON CONFLICT(ad_id,day) DO UPDATE SET clicks=clicks+1').bind(B.id, day())]));
    return J({ link: a?.link || null });
  }
  // "Watch Now": the bot sends the video straight to the user's chat (no token exposed, no size limit)
  if (p === '/api/watch' && post) {
    const x = await D.prepare('SELECT * FROM posts WHERE id=? AND is_deleted=0').bind(B.id).first();
    if (!x) return J({ error: 'gone' }, 404);
    const m = x.type === 'photo' ? 'sendPhoto' : 'sendVideo';
    await tg(env, m, { chat_id: me.tg_id, [x.type === 'photo' ? 'photo' : 'video']: x.file_id, caption: [x.caption || '', brandName(S, env) && '🎬 ' + brandName(S, env)].filter(Boolean).join('\n\n').slice(0, 1000), protect_content: S.protect_content === '1' });
    ctx.waitUntil(D.prepare('UPDATE posts SET views=views+1 WHERE id=?').bind(x.id).run());
    return J({ ok: 1 });
  }
  if (p === '/api/like' && post) {
    const r = await D.prepare('DELETE FROM likes WHERE post_id=? AND user_id=?').bind(B.id, me.tg_id).run();
    if (r.meta.changes) { await D.prepare('UPDATE posts SET likes_count=MAX(likes_count-1,0) WHERE id=?').bind(B.id).run(); return J({ liked: false }); }
    await D.batch([D.prepare('INSERT OR IGNORE INTO likes(post_id,user_id) VALUES(?,?)').bind(B.id, me.tg_id), D.prepare('UPDATE posts SET likes_count=likes_count+1 WHERE id=?').bind(B.id)]);
    ctx.waitUntil(notifyPost(env, ctx, S, me, B.id, 'like', 'liked your post ❤️'));
    return J({ liked: true });
  }
  if (p === '/api/comments') return J({ items: (await D.prepare('SELECT c.id,c.text,c.created_at,u.full_name,u.photo,u.is_private,u.tg_id FROM comments c JOIN users u ON u.tg_id=c.user_id WHERE c.post_id=? AND c.is_deleted=0 ORDER BY c.id DESC LIMIT 50').bind(q.get('post_id')).all()).results });
  if (p === '/api/comment' && post) {
    const txt = String(B.text || '').trim().slice(0, 300); if (!txt) return J({ error: 'empty' }, 400);
    await D.batch([D.prepare('INSERT INTO comments(post_id,user_id,text) VALUES(?,?,?)').bind(B.post_id, me.tg_id, txt), D.prepare('UPDATE posts SET comments_count=comments_count+1 WHERE id=?').bind(B.post_id)]);
    ctx.waitUntil(notifyPost(env, ctx, S, me, B.post_id, 'comment', 'commented on your post 💬'));
    for (const tid of (Array.isArray(B.tags) ? B.tags : []).slice(0, 10)) if (+tid) ctx.waitUntil(notify(env, ctx, S, +tid, 'tag', me.tg_id, +B.post_id, 'tagged you in a comment 🏷'));
    return J({ ok: 1 });
  }
  if (p === '/api/share' && post) {
    ctx.waitUntil(D.prepare('UPDATE posts SET shares_count=shares_count+1 WHERE id=?').bind(B.id).run());
    ctx.waitUntil(notifyPost(env, ctx, S, me, B.id, 'share', 'shared your post 🔗'));
    const x = await D.prepare('SELECT type,file_id,caption,thumb_url FROM posts WHERE id=? AND is_deleted=0').bind(B.id).first();
    const link = deepLink(env, B.id);
    if (!x) return J({ link });
    const kb = { inline_keyboard: [[{ text: x.type === 'photo' ? (S.view_button || '🖼 View Photo') : x.type === 'video' ? (S.watch_button || '▶️ Watch Now') : (S.menu_button_text || 'Open'), url: link }]] };
    const cap = (x.caption || '').slice(0, 900), origin = appUrl(env, S);
    let result;
    if (x.type === 'video' && x.file_id) result = { type: 'video', id: 'v' + B.id, video_file_id: x.file_id, title: cap.slice(0, 60) || 'Video', caption: cap, reply_markup: kb };
    else if (x.type === 'photo' && x.file_id) result = { type: 'photo', id: 'p' + B.id, photo_file_id: x.file_id, caption: cap, reply_markup: kb };
    else if (x.thumb_url) result = { type: 'photo', id: 'v' + B.id, photo_url: origin + x.thumb_url, thumbnail_url: origin + x.thumb_url, caption: cap, reply_markup: kb };
    else result = { type: 'article', id: 't' + B.id, title: 'Post', input_message_content: { message_text: cap || 'New post' }, reply_markup: kb };
    const j = await (await tg(env, 'savePreparedInlineMessage', { user_id: me.tg_id, result, allow_user_chats: true, allow_bot_chats: true, allow_group_chats: true, allow_channel_chats: true })).json();
    return J({ link, pid: j.ok ? j.result.id : null });
  }
  if (p === '/api/follow' && post) {
    if (B.id === me.tg_id) return J({ error: 'self' }, 400);
    const r = await D.prepare('DELETE FROM follows WHERE follower_id=? AND following_id=?').bind(me.tg_id, B.id).run();
    if (!r.meta.changes) { await D.prepare('INSERT OR IGNORE INTO follows(follower_id,following_id) VALUES(?,?)').bind(me.tg_id, B.id).run(); ctx.waitUntil(notify(env, ctx, S, B.id, 'follow', me.tg_id, null, 'started following you ➕')); }
    return J({ following: !r.meta.changes });
  }
  if (p === '/api/user') { // duba profile (private = an hana)
    const id = +q.get('id') || me.tg_id;
    const u = await D.prepare('SELECT tg_id,username,full_name,photo,country,state,city,gender,bio,extra,role,is_private,is_verified,age,created_at,followers_boost,likes_boost FROM users WHERE tg_id=?').bind(id).first();
    if (!u) return J({ error: 'none' }, 404);
    if (u.is_private && id !== me.tg_id && !admin) return J({ error: 'private' }, 403);
    const [a, b, c, d, e, g] = await D.batch([
      D.prepare('SELECT COUNT(*) n FROM follows WHERE following_id=?').bind(id), D.prepare('SELECT COUNT(*) n FROM posts WHERE author_id=? AND is_deleted=0').bind(id),
      D.prepare('SELECT COUNT(*) n FROM follows WHERE follower_id=? AND following_id=?').bind(me.tg_id, id),
      D.prepare('SELECT id,type,caption,views,likes_count,comments_count,shares_count,created_at,phone,location,country,EXISTS(SELECT 1 FROM likes l WHERE l.post_id=posts.id AND l.user_id=?) liked FROM posts WHERE author_id=? AND is_deleted=0 ORDER BY id DESC LIMIT 60').bind(me.tg_id, id),
      D.prepare('SELECT (SELECT COUNT(*) FROM likes WHERE user_id=?1)+(SELECT COUNT(*) FROM comments WHERE user_id=?1) n').bind(id),
      D.prepare('SELECT COALESCE(SUM(likes_count),0) n FROM posts WHERE author_id=? AND is_deleted=0').bind(id)]);
    return J({ user: u, followers: a.results[0].n + (u.followers_boost || 0), likes: g.results[0].n + (u.likes_boost || 0), posts_count: b.results[0].n, following: !!c.results[0].n, posts: d.results, activity: e.results[0].n });
  }
  if (p === '/api/me/update' && post) {
    const ok = ['full_name', 'phone', 'country', 'state', 'city', 'gender', 'bio', 'extra', 'is_private', 'age', 'photo'];
    if (B.photo && !/^\/m\/[a-f0-9]+$/.test(B.photo)) delete B.photo;
    const k = Object.keys(B).filter(x => ok.includes(x)); if (!k.length) return J({ ok: 1 });
    await D.prepare(`UPDATE users SET ${k.map(x => x + '=?').join(',')} WHERE tg_id=?`).bind(...k.map(x => (x === 'extra' ? JSON.stringify(B[x]) : B[x] ?? null)), me.tg_id).run();
    return J({ ok: 1 });
  }
  if (p === '/api/apply' && post) {
    if (me.role !== 'user') return J({ error: 'member' }, 409); // already a member
    const open = await D.prepare("SELECT id FROM applications WHERE user_id=? AND status='pending'").bind(me.tg_id).first();
    if (open) return J({ error: 'pending' }, 409); // pending: cannot re-apply
    await D.prepare('INSERT INTO applications(user_id,full_name,tg_username,phone,country,state,city,gender,photo,about,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .bind(me.tg_id, B.full_name, B.tg_username, B.phone, B.country, B.state, B.city, B.gender, (/^\/m\/[a-f0-9]+$/.test(B.photo || '') ? B.photo : me.photo), B.about || '', B.reason).run();
    return J({ ok: 1 });
  }
  if (p === '/api/apply/status') return J({ status: (await D.prepare('SELECT status FROM applications WHERE user_id=? ORDER BY id DESC LIMIT 1').bind(me.tg_id).first())?.status || null });

  // image upload (compressed in the browser, stored in D1, served from /m/<id>)
  if (p === '/api/upload' && post) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(B.data || '');
    if (!m || m[2].length > 1.5e6) return J({ error: 'bad' }, 400);
    if (!['avatar', 'chat'].includes(B.kind) && !admin && me.role !== 'admin2') return J({ error: 'forbidden' }, 403); // banners/ads: main admin only
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    await D.prepare('INSERT INTO media(id,mime,data,owner_id) VALUES(?,?,?,?)').bind(id, m[1], m[2], me.tg_id).run();
    return J({ url: '/m/' + id });
  }
  const poster = POSTERS.includes(me.role);
  if (p === '/api/post' && post) { // photo post or description-only post
    if (!poster) return J({ error: 'forbidden' }, 403);
    const qm = await quotaMsg(env, me, S); if (qm) return J({ error: 'limit', msg: qm }, 403);
    const meta = { is_available: B.avail === undefined ? undefined : !!B.avail, caption: B.caption, phone: String(B.phone || '').slice(0, 40), country: B.country, location: String(B.location || '').slice(0, 80) };
    if (!B.data) {
      if (!String(B.caption || '').trim()) return J({ error: 'empty' }, 400);
      return J(await createPost(env, me, S, { type: 'text', ...meta }));
    }
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(B.data || ''); if (!m) return J({ error: 'bad' }, 400);
    const r = await sendMedia(env, S, me, 'sendPhoto', 'photo', new Blob([Uint8Array.from(atob(m[2]), c => c.charCodeAt(0))], { type: m[1] }), 'photo.jpg', { caption: '✅ Photo posted' });
    if (!r) return J({ error: 'tg' }, 502);
    const f = r.result.photo[r.result.photo.length - 1].file_id;
    const ex = []; // extra photos make one swipeable post (up to 5 in total)
    for (const d of (Array.isArray(B.more) ? B.more : []).slice(0, 4)) { const mm = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(d || ''); if (!mm) continue; const rr = await sendMedia(env, S, me, 'sendPhoto', 'photo', new Blob([Uint8Array.from(atob(mm[2]), c => c.charCodeAt(0))], { type: mm[1] }), 'photo.jpg', { caption: '✅ Photo posted' }); if (rr) ex.push(rr.result.photo[rr.result.photo.length - 1].file_id); }
    return J(await createPost(env, me, S, { type: 'photo', file_id: f, thumb_id: f, extra: ex.length ? JSON.stringify(ex) : null, ...meta }));
  }
  if (p === '/api/post/video' && post) { // video uploaded from the app to R2
    if (!poster || !R2(env)) return J({ error: 'forbidden' }, 403);
    const qm = await quotaMsg(env, me, S); if (qm) return J({ error: 'limit', msg: qm }, 403);
    if (!/^v\/[a-f0-9]+\.mp4$/.test(B.key || '')) return J({ error: 'bad' }, 400);
    let thumb_url = null; const m = /^data:image\/jpeg;base64,(.+)$/.exec(B.thumb || '');
    if (m && m[1].length < 1.5e6) { const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20); await D.prepare('INSERT INTO media(id,mime,data,owner_id) VALUES(?,?,?,?)').bind(id, 'image/jpeg', m[1], me.tg_id).run(); thumb_url = '/m/' + id; }
    return J(await createPost(env, me, S, { type: 'video', is_available: !!B.avail, video_key: B.key, thumb_url, duration: Math.round(+B.duration || 0) || null, caption: B.caption, phone: String(B.phone || '').slice(0, 40), country: B.country, location: String(B.location || '').slice(0, 80) }));
  }
  if (p === '/api/draft' && post) { // big videos can still be sent in the bot chat
    if (!poster) return J({ error: 'forbidden' }, 403);
    const qm = await quotaMsg(env, me, S); if (qm) return J({ error: 'limit', msg: qm }, 403);
    await D.prepare('INSERT OR REPLACE INTO drafts(user_id,caption,is_available,expires_at,phone,country,location) VALUES(?,?,?,?,?,?,?)')
      .bind(me.tg_id, String(B.caption || '').slice(0, 500), B.avail ? 1 : 0, t + 1800, String(B.phone || '').slice(0, 40), B.country || null, String(B.location || '').slice(0, 80)).run();
    ctx.waitUntil(tg(env, 'sendMessage', { chat_id: me.tg_id, text: '🎬 Send your video(s) now. They will be posted with your description, phone and location. Send /done when finished.' }));
    return J({ ok: 1 });
  }
  if (p === '/api/view' && post) { ctx.waitUntil(D.prepare('UPDATE posts SET views=views+1 WHERE id=? AND is_deleted=0').bind(B.id).run()); return J({ ok: 1 }); }
  if (p === '/api/notifs') {
    const items = (await D.prepare("SELECT n.id,n.type,n.actor_id,n.post_id,n.text,n.is_read,n.created_at,CASE WHEN u.is_private=1 THEN 'Someone' ELSE u.full_name END actor_name,CASE WHEN u.is_private=1 THEN NULL ELSE u.photo END actor_photo FROM notifications n LEFT JOIN users u ON u.tg_id=n.actor_id WHERE n.user_id=? ORDER BY n.id DESC LIMIT 40").bind(me.tg_id).all()).results;
    ctx.waitUntil(D.prepare('UPDATE notifications SET is_read=1 WHERE user_id=? AND is_read=0').bind(me.tg_id).run());
    return J({ items });
  }

  // ---------- REPORTS ----------
  if (p === '/api/report' && post) {
    const ty = ['post', 'user', 'message', 'group', 'other'].includes(B.type) ? B.type : 'other', id = +B.id || null;
    const sn = { post: ['caption', 'posts', 'id'], user: ['full_name', 'users', 'tg_id'], message: ['text', 'messages', 'id'], group: ['title', 'chats', 'id'] }[ty];
    const snap = sn && id ? (await D.prepare(`SELECT ${sn[0]} v FROM ${sn[1]} WHERE ${sn[2]}=?`).bind(id).first())?.v || '' : '';
    const dup = id && await D.prepare("SELECT 1 x FROM reports WHERE reporter_id=? AND target_type=? AND target_id=? AND status='pending'").bind(me.tg_id, ty, id).first();
    if (!dup) {
      await D.prepare('INSERT INTO reports(reporter_id,target_type,target_id,reason,details,snapshot) VALUES(?,?,?,?,?,?)').bind(me.tg_id, ty, id, String(B.reason || '').slice(0, 60), String(B.details || '').slice(0, 500), String(snap).slice(0, 300)).run();
      for (const a of (await D.prepare("SELECT tg_id FROM users WHERE role='admin'").all()).results) ctx.waitUntil(notify(env, ctx, S, a.tg_id, 'report', me.tg_id, null, 'sent a report 🚩'));
    }
    return J({ ok: 1 });
  }
  // ---------- CHAT (everything is OFF until the main admin turns chat_enabled on) ----------
  if (p.startsWith('/api/chat/')) {
    if (S.chat_enabled !== '1') return J({ error: 'off' }, 403);
    const c = p.slice(10), no = (e = 'forbidden', s = 403) => J({ error: e }, s);
    const touch = (chat, last) => D.prepare("INSERT INTO chat_members(chat_id,user_id,role,last_read) VALUES(?1,?2,'reader',?3) ON CONFLICT(chat_id,user_id) DO UPDATE SET last_read=MAX(last_read,?3)").bind(chat, me.tg_id, last).run();
    const peerOf = (chat) => `(SELECT u.PF FROM chat_members x JOIN users u ON u.tg_id=x.user_id WHERE x.chat_id=${chat}.id AND x.user_id!=?1 AND ${chat}.kind='dm')`;
    if (c === 'list') {
      const rows = (await D.prepare(`SELECT c.id,c.kind,c.title,c.photo,
        (SELECT text FROM messages WHERE chat_id=c.id AND is_deleted=0 ORDER BY id DESC LIMIT 1) last,
        (SELECT created_at FROM messages WHERE chat_id=c.id AND is_deleted=0 ORDER BY id DESC LIMIT 1) last_at,
        (SELECT COUNT(*) FROM messages m WHERE m.chat_id=c.id AND m.is_deleted=0 AND m.id>cm.last_read AND m.user_id!=?1) unread,
        ${peerOf('c').replace('PF', 'full_name')} peer, ${peerOf('c').replace('PF', 'photo')} peer_photo, ${peerOf('c').replace('PF', 'is_private')} peer_private, ${peerOf('c').replace('PF', 'last_seen')} peer_seen,
        (SELECT u.full_name FROM messages m2 JOIN users u ON u.tg_id=m2.user_id WHERE m2.chat_id=c.id AND m2.is_deleted=0 AND u.is_private=0 ORDER BY m2.id DESC LIMIT 1) last_from
        FROM chats c JOIN chat_members cm ON cm.chat_id=c.id AND cm.user_id=?1
        WHERE cm.role IN ('member','admin','owner') ORDER BY COALESCE(last_at,c.created_at) DESC LIMIT 100`).bind(me.tg_id).all()).results;
      return J({ items: rows.map(r => { const pv = r.peer_private && !admin; return { id: r.id, kind: r.kind, title: r.title || (pv ? 'Private user' : r.peer) || 'Chat', photo: r.kind === 'dm' ? (pv ? null : r.peer_photo) : r.photo, last: r.last, last_at: r.last_at, unread: r.unread, last_from: r.kind === 'group' ? r.last_from : null, online: r.kind === 'dm' && (r.peer_seen || 0) > now() - 90 }; }) });
    }
    if (c === 'summary') { // unread counters + the newest unread message (who / which group) for the badge and banner
      const adm = admin ? 1 : 0, cut = now() - 86400;
      const [a, s2, pb, an, lt] = await D.batch([
        D.prepare("SELECT COALESCE(SUM(cnt),0) n FROM (SELECT (SELECT COUNT(*) FROM messages m WHERE m.chat_id=cm.chat_id AND m.is_deleted=0 AND m.id>cm.last_read AND m.user_id!=?1) cnt FROM chat_members cm WHERE cm.user_id=?1 AND cm.role IN ('member','admin','owner'))").bind(me.tg_id),
        D.prepare("SELECT COUNT(*) n FROM messages m JOIN chats c ON c.id=m.chat_id WHERE c.kind='support' AND m.is_deleted=0 AND m.user_id!=?1 AND m.created_at>?2 AND (c.owner_id=?1 OR (?3=1 AND m.user_id=c.owner_id)) AND m.id>COALESCE((SELECT last_read FROM chat_members WHERE chat_id=c.id AND user_id=?1),0)").bind(me.tg_id, cut, adm),
        D.prepare("SELECT COUNT(*) n FROM messages WHERE chat_id=1 AND is_deleted=0 AND user_id!=?1 AND id>COALESCE((SELECT last_read FROM chat_members WHERE chat_id=1 AND user_id=?1),(SELECT COALESCE(MAX(id),0) FROM messages WHERE chat_id=1))").bind(me.tg_id),
        D.prepare("SELECT COUNT(*) n FROM messages WHERE chat_id=2 AND is_deleted=0 AND user_id!=?1 AND id>COALESCE((SELECT last_read FROM chat_members WHERE chat_id=2 AND user_id=?1),0)").bind(me.tg_id),
        D.prepare(`SELECT m.id,m.chat_id,m.text,c.kind,c.title,u.full_name,u.is_private FROM messages m JOIN chats c ON c.id=m.chat_id LEFT JOIN chat_members cm ON cm.chat_id=c.id AND cm.user_id=?1 LEFT JOIN users u ON u.tg_id=m.user_id
          WHERE m.is_deleted=0 AND m.user_id!=?1 AND ((c.kind IN ('dm','group') AND cm.role IN ('member','admin','owner') AND m.id>cm.last_read) OR (c.kind='support' AND m.created_at>?3 AND (c.owner_id=?1 OR (?2=1 AND m.user_id=c.owner_id)) AND m.id>COALESCE(cm.last_read,0)) OR (c.kind='announce' AND m.id>COALESCE(cm.last_read,0))) ORDER BY m.id DESC LIMIT 1`).bind(me.tg_id, adm, cut)]);
      const L = lt.results[0], who = L && (L.is_private && !admin ? 'Someone' : L.full_name || 'User');
      const latest = L ? { id: L.id, chat: L.chat_id, kind: L.kind, title: L.kind === 'group' ? L.title : L.kind === 'support' ? (admin ? who : 'Support') : L.kind === 'announce' ? 'Announcement' : who, from: who, text: String(L.text || '').startsWith('/m/') ? '📷 Photo' : String(L.text || '').split('\n')[0].slice(0, 60) } : null;
      const support = s2.results[0].n, announce = an.results[0].n;
      return J({ total: a.results[0].n + support + announce, support, public: pb.results[0].n, announce, latest });
    }
    if (c === 'support') { // every person has one private support thread; only the main admin can read all of them
      let r = await D.prepare("SELECT id FROM chats WHERE kind='support' AND owner_id=?").bind(me.tg_id).first();
      if (!r) r = { id: (await D.prepare("INSERT INTO chats(kind,title,owner_id) VALUES('support','Support',?)").bind(me.tg_id).run()).meta.last_row_id };
      return J({ id: r.id });
    }
    if (c === 'support_list') {
      if (!admin) return no();
      return J({ items: (await D.prepare(`SELECT c.id,u.full_name,u.photo,
        (SELECT text FROM messages WHERE chat_id=c.id AND is_deleted=0 ORDER BY id DESC LIMIT 1) last,
        (SELECT MAX(id) FROM messages WHERE chat_id=c.id) lid,
        (SELECT COUNT(*) FROM messages m WHERE m.chat_id=c.id AND m.user_id=c.owner_id AND m.is_deleted=0 AND m.id>COALESCE((SELECT last_read FROM chat_members WHERE chat_id=c.id AND user_id=?1),0)) unread
        FROM chats c JOIN users u ON u.tg_id=c.owner_id WHERE c.kind='support' AND EXISTS(SELECT 1 FROM messages WHERE chat_id=c.id AND created_at>?2) ORDER BY lid DESC LIMIT 100`).bind(me.tg_id, now() - 86400).all()).results });
    }
    if (c === 'users') {
      const s = (q.get('s') || '').trim().slice(0, 40); if (s.length < 2) return J({ items: [] });
      return J({ items: (await D.prepare('SELECT tg_id,full_name,username,photo FROM users WHERE is_banned=0 AND is_private=0 AND tg_id!=?1 AND (full_name LIKE ?2 OR username LIKE ?2) ORDER BY last_seen DESC LIMIT 20').bind(me.tg_id, '%' + s + '%').all()).results });
    }
    if (c === 'msgs') {
      const id = +q.get('chat'), after = +q.get('after') || 0, x = await chatCtx(env, me, id); if (!x || !x.read) return no();
      const rows = (await D.prepare('SELECT m.id,m.user_id,m.text,m.created_at,u.full_name,u.photo,u.is_private,u.role,m.kind,m.reply_to,(SELECT r.text FROM messages r WHERE r.id=m.reply_to) rtext,(SELECT CASE WHEN u2.is_private=1 THEN \'Private\' ELSE u2.full_name END FROM messages r2 JOIN users u2 ON u2.tg_id=r2.user_id WHERE r2.id=m.reply_to) rname FROM messages m LEFT JOIN users u ON u.tg_id=m.user_id WHERE m.chat_id=?1 AND m.is_deleted=0 AND m.id>?2 AND m.created_at>?4 AND m.user_id NOT IN (SELECT blocked_id FROM blocks WHERE user_id=?5) ORDER BY m.id DESC LIMIT ?3').bind(id, after, after ? 100 : 60, x.c.kind === 'support' ? now() - 86400 : 0, me.tg_id).all()).results.reverse();
      const items = rows.map(r => { const mine = r.user_id === me.tg_id, hide = r.is_private && !admin && !mine, sup = x.c.kind === 'support' && r.user_id !== x.c.owner_id && !admin;
        return { id: r.id, mine, uid: hide || sup ? null : r.user_id, name: sup ? 'Support' : hide ? 'Private' : r.full_name, photo: hide || sup ? null : r.photo, role: r.role === 'admin' ? 'admin' : '', text: r.text, kind: r.kind, reply: r.reply_to ? { name: r.rname || 'User', text: String(r.rtext || '').startsWith('/m/') ? '📷 Photo' : String(r.rtext || '').split('\n')[0].slice(0, 60) } : null, created_at: r.created_at }; });
      if (rows.length) ctx.waitUntil(touch(id, rows[rows.length - 1].id));
      let chat = null;
      if (!after) {
        let title = x.c.title, photo = x.c.photo, peer = null, count = 0, blocked = false;
        if (x.c.kind === 'group') count = (await D.prepare("SELECT COUNT(*) n FROM chat_members WHERE chat_id=? AND role IN ('member','admin','owner')").bind(id).first()).n;
        if (x.c.kind === 'public') count = (await D.prepare('SELECT COUNT(*) n FROM users WHERE is_banned=0').first()).n;
        if (x.c.kind === 'dm') { const o = await D.prepare('SELECT u.tg_id,u.full_name,u.photo,u.is_private FROM chat_members m JOIN users u ON u.tg_id=m.user_id WHERE m.chat_id=? AND m.user_id!=?').bind(id, me.tg_id).first(), pv = o?.is_private && !admin; title = !o ? 'Chat' : pv ? 'Private user' : o.full_name; photo = o && !pv ? o.photo : null; peer = o && !pv ? o.tg_id : null; if (o) blocked = !!(await D.prepare('SELECT 1 x FROM blocks WHERE user_id=? AND blocked_id=?').bind(me.tg_id, o.tg_id).first()); }
        if (x.c.kind === 'support') { if (admin && x.c.owner_id !== me.tg_id) { const o = await D.prepare('SELECT full_name,photo FROM users WHERE tg_id=?').bind(x.c.owner_id).first(); title = o?.full_name || 'User'; photo = o?.photo || null; } else title = 'Support'; }
        chat = { id, kind: x.c.kind, title: title || 'Chat', photo, locked: x.c.locked, allow_add: x.c.allow_add, can_manage: x.manage, member: x.mem, owner: x.own, gadm: x.gadm, count, peer, blocked, descr: x.c.descr, edit_info: x.c.edit_info, can_edit: x.canedit, can_add: x.manage || x.gadm || !!(x.c.allow_add && x.mem) };
      }
      let seen = 0, online = null;
      if (x.c.kind === 'dm' || x.c.kind === 'support') { const o = await D.prepare('SELECT MAX(cm.last_read) lr, MAX(u.last_seen) ls FROM chat_members cm JOIN users u ON u.tg_id=cm.user_id WHERE cm.chat_id=? AND cm.user_id!=?').bind(id, me.tg_id).first(); seen = o?.lr || 0; if (x.c.kind === 'dm' || admin) online = (o?.ls || 0) > now() - 90; }
      if ((LSW.get(me.tg_id) || 0) < Date.now() - 60000) { LSW.set(me.tg_id, Date.now()); ctx.waitUntil(D.prepare('UPDATE users SET last_seen=? WHERE tg_id=?').bind(now(), me.tg_id).run()); } // keeps "online" accurate
      return J({ chat, items, post: x.post, seen, online });
    }
    if (c === 'members') {
      const id = +q.get('chat'), x = await chatCtx(env, me, id); if (!x || !x.read) return no();
      if (x.c.kind !== 'group') return J({ items: [], count: 0 });
      const rows = (await D.prepare("SELECT m.user_id,m.role,u.full_name,u.photo,u.is_private,u.last_seen FROM chat_members m JOIN users u ON u.tg_id=m.user_id WHERE m.chat_id=? AND m.role IN ('member','admin','owner') ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END LIMIT 200").bind(id).all()).results;
      return J({ count: rows.length, link: deepLink(env, id, 'g'), items: rows.map(r => { const h = r.is_private && !admin && r.user_id !== me.tg_id; return { user_id: h ? null : r.user_id, role: r.role, full_name: h ? 'Private' : r.full_name, photo: h ? null : r.photo, online: !h && (r.last_seen || 0) > now() - 90 }; }) });
    }
    if (c === 'send' && post) {
      const x = await chatCtx(env, me, +B.chat); if (!x || !x.post) return no();
      const txt = String(B.text || '').trim().slice(0, 1000); if (!txt) return no('empty', 400);
      if (!admin && !chatRL(me.tg_id)) return no('slow', 429);
      let peer = null;
      if (x.c.kind === 'dm') { peer = await D.prepare('SELECT u.tg_id,u.is_private,u.is_banned FROM chat_members m JOIN users u ON u.tg_id=m.user_id WHERE m.chat_id=? AND m.user_id!=?').bind(x.c.id, me.tg_id).first(); if (!peer || peer.is_banned || (peer.is_private && !admin)) return no('private'); if (await D.prepare('SELECT 1 x FROM blocks WHERE (user_id=?1 AND blocked_id=?2) OR (user_id=?2 AND blocked_id=?1)').bind(me.tg_id, peer.tg_id).first()) return no('blocked'); }
      const rp = B.reply ? (await D.prepare('SELECT id FROM messages WHERE id=? AND chat_id=?').bind(+B.reply, x.c.id).first())?.id || null : null;
      const r = await D.prepare('INSERT INTO messages(chat_id,user_id,text,reply_to) VALUES(?,?,?,?)').bind(x.c.id, me.tg_id, txt, rp).run();
      ctx.waitUntil(touch(x.c.id, r.meta.last_row_id));
      if (peer) ctx.waitUntil(notify(env, ctx, S, peer.tg_id, 'chat', me.tg_id, -x.c.id, 'sent you a message 💬'));
      if (x.c.kind === 'support') {
        if (x.c.owner_id !== me.tg_id) ctx.waitUntil(notify(env, ctx, S, x.c.owner_id, 'chat', null, -x.c.id, 'Support replied to you 🎧')); // the admin's name is never shown
        else for (const a of (await D.prepare("SELECT tg_id FROM users WHERE role='admin'").all()).results) ctx.waitUntil(notify(env, ctx, S, a.tg_id, 'chat', me.tg_id, -x.c.id, 'sent a support message 🎧'));
      }
      for (const tid of (Array.isArray(B.tags) ? B.tags : []).slice(0, 10)) if (+tid && +tid !== peer?.tg_id) ctx.waitUntil(notify(env, ctx, S, +tid, 'chat', me.tg_id, -x.c.id, 'mentioned you in a chat 🏷'));
      return J({ id: r.meta.last_row_id });
    }
    if (c === 'msg_delete' && post) {
      const m = await D.prepare('SELECT chat_id,user_id FROM messages WHERE id=?').bind(+B.id).first(); if (!m) return no('none', 404);
      const x = await chatCtx(env, me, m.chat_id); if (!x || !x.read || !(admin || x.manage || x.gadm || m.user_id === me.tg_id)) return no();
      await D.prepare('UPDATE messages SET is_deleted=1 WHERE id=?').bind(+B.id).run(); return J({ ok: 1 });
    }
    if (c === 'group/role' && post) { // the owner makes members group admins (and takes it back)
      const x = await chatCtx(env, me, +B.chat); if (!x || x.c.kind !== 'group' || !x.manage) return no();
      const role = B.role === 'admin' ? 'admin' : 'member', r = await D.prepare("UPDATE chat_members SET role=? WHERE chat_id=? AND user_id=? AND role IN ('member','admin')").bind(role, x.c.id, +B.user).run();
      if (role === 'admin' && r.meta.changes) ctx.waitUntil(notify(env, ctx, S, +B.user, 'chat', me.tg_id, -x.c.id, 'made you a group admin ⭐')); return J({ ok: 1 });
    }
    if (c === 'block' && post) { const u = +B.user; if (!u || u === me.tg_id) return no('bad', 400); if (B.on) await D.prepare('INSERT OR IGNORE INTO blocks(user_id,blocked_id) VALUES(?,?)').bind(me.tg_id, u).run(); else await D.prepare('DELETE FROM blocks WHERE user_id=? AND blocked_id=?').bind(me.tg_id, u).run(); return J({ ok: 1 }); }
    if (c === 'dm' && post) {
      const uid = +B.user; if (!uid || uid === me.tg_id) return no('bad', 400);
      const u = await D.prepare('SELECT tg_id,is_private,is_banned FROM users WHERE tg_id=?').bind(uid).first();
      if (!u || u.is_banned) return no('none', 404); if (u.is_private && !admin) return no('private'); if (await D.prepare('SELECT 1 x FROM blocks WHERE (user_id=?1 AND blocked_id=?2) OR (user_id=?2 AND blocked_id=?1)').bind(me.tg_id, uid).first()) return no('blocked');
      const key = Math.min(uid, me.tg_id) + ':' + Math.max(uid, me.tg_id);
      let r = await D.prepare('SELECT id FROM chats WHERE dm_key=?').bind(key).first();
      if (!r) { const id = (await D.prepare("INSERT INTO chats(kind,owner_id,dm_key) VALUES('dm',?,?)").bind(me.tg_id, key).run()).meta.last_row_id; await D.batch([D.prepare("INSERT OR IGNORE INTO chat_members(chat_id,user_id,role) VALUES(?,?,'member')").bind(id, me.tg_id), D.prepare("INSERT OR IGNORE INTO chat_members(chat_id,user_id,role) VALUES(?,?,'member')").bind(id, uid)]); r = { id }; }
      return J({ id: r.id });
    }
    if (c === 'group/create' && post) {
      if (!poster) return no(); const title = String(B.title || '').trim().slice(0, 40); if (!title) return no('empty', 400);
      if (!admin && (await D.prepare("SELECT COUNT(*) n FROM chats WHERE kind='group' AND owner_id=?").bind(me.tg_id).first()).n >= 5) return no('limit');
      const id = (await D.prepare("INSERT INTO chats(kind,title,owner_id) VALUES('group',?,?)").bind(title, me.tg_id).run()).meta.last_row_id;
      await D.prepare("INSERT INTO chat_members(chat_id,user_id,role) VALUES(?,?,'owner')").bind(id, me.tg_id).run(); return J({ id });
    }
    if (c === 'group/update' && post) {
      const x = await chatCtx(env, me, +B.chat); if (!x || !['group', 'public', 'announce'].includes(x.c.kind) || !(x.manage || x.canedit)) return no();
      const o = {};
      if (B.title !== undefined) o.title = String(B.title).trim().slice(0, 40) || x.c.title;
      if (B.photo !== undefined) o.photo = /^\/m\/[a-f0-9]+$/.test(B.photo || '') ? B.photo : null;
      if (B.descr !== undefined && x.c.kind === 'group') o.descr = String(B.descr).trim().slice(0, 300);
      if (B.locked !== undefined && x.c.kind !== 'announce' && x.manage) o.locked = B.locked ? 1 : 0;
      if (B.edit_info !== undefined && x.c.kind === 'group' && x.manage) o.edit_info = B.edit_info ? 1 : 0;
      if (B.allow_add !== undefined && x.c.kind === 'group' && x.manage) o.allow_add = B.allow_add ? 1 : 0;
      const k = Object.keys(o); if (k.length) await D.prepare(`UPDATE chats SET ${k.map(f => f + '=?').join(',')} WHERE id=?`).bind(...k.map(f => o[f]), x.c.id).run();
      return J({ ok: 1 });
    }
    if (c === 'group/add' && post) {
      const x = await chatCtx(env, me, +B.chat); if (!x || x.c.kind !== 'group' || !(x.manage || x.gadm || (x.c.allow_add && x.mem))) return no();
      const u = await D.prepare('SELECT tg_id,is_private,is_banned FROM users WHERE tg_id=?').bind(+B.user).first(); if (!u || u.is_banned) return no('none', 404); if (u.is_private && !admin) return no('private');
      await D.prepare("INSERT INTO chat_members(chat_id,user_id,role) VALUES(?,?,'member') ON CONFLICT(chat_id,user_id) DO UPDATE SET role=CASE WHEN role IN ('owner','admin') THEN role ELSE 'member' END").bind(x.c.id, u.tg_id).run();
      ctx.waitUntil(notify(env, ctx, S, u.tg_id, 'chat', me.tg_id, -x.c.id, 'added you to a group 👥')); return J({ ok: 1 });
    }
    if (c === 'group/remove' && post) {
      const x = await chatCtx(env, me, +B.chat); if (!x || x.c.kind !== 'group' || !(x.manage || x.gadm) || +B.user === x.c.owner_id) return no();
      const tr = await D.prepare('SELECT role FROM chat_members WHERE chat_id=? AND user_id=?').bind(x.c.id, +B.user).first(); if (tr?.role === 'admin' && !x.manage) return no(); // group admins cannot remove other admins
      await D.prepare("DELETE FROM chat_members WHERE chat_id=? AND user_id=? AND role!='owner'").bind(x.c.id, +B.user).run(); return J({ ok: 1 });
    }
    if (c === 'group/leave' && post) {
      const x = await chatCtx(env, me, +B.chat); if (!x || x.c.kind !== 'group' || x.own) return no();
      await D.prepare('DELETE FROM chat_members WHERE chat_id=? AND user_id=?').bind(x.c.id, me.tg_id).run(); return J({ ok: 1 });
    }
    if (c === 'join' && post) { // join through a shared link (only if the owner allowed it)
      const g = await D.prepare("SELECT id,allow_add FROM chats WHERE id=? AND kind='group'").bind(+B.chat).first(); if (!g || !g.allow_add) return no();
      await D.prepare("INSERT INTO chat_members(chat_id,user_id,role) VALUES(?,?,'member') ON CONFLICT(chat_id,user_id) DO UPDATE SET role=CASE WHEN role IN ('owner','admin') THEN role ELSE 'member' END").bind(g.id, me.tg_id).run(); return J({ ok: 1 });
    }
    return no('notfound', 404);
  }

  // ---------- ADMIN (main admin only) ----------
  if (p.startsWith('/api/admin/')) {
    if (!admin && me.role !== 'admin2') return J({ error: 'forbidden' }, 403);
    const a = p.slice(11);
    const AREA = { approve: 'applications', apps: 'applications', app: 'applications', users: 'users', user: 'users', followers: 'users', unfollow: 'users', broadcast: 'broadcast', broadcasts: 'broadcast', broadcast_errors: 'broadcast', stats: 'stats' };
    const area = a.startsWith('t/') ? ({ users: 'users', applications: 'applications', banners: 'banners' })[a.slice(2)] : AREA[a.split('/')[0]];
    if (!admin) { // second admin: only Users, Applications, Broadcast, Banners (and only the areas the main admin allowed)
      let perms = A2_AREAS; try { if (me.perms) perms = JSON.parse(me.perms); } catch {}
      if (!area || (area !== 'stats' && !perms.includes(area))) return J({ error: 'forbidden' }, 403);
    }
    if (a === 'overview') {
      const r = await D.batch([
        D.prepare('SELECT COUNT(*) n,SUM(role=\'super_admin\') sa,SUM(is_banned) banned,SUM(last_seen>?) active24 FROM users').bind(t - 86400),
        D.prepare('SELECT COUNT(*) n FROM posts WHERE is_deleted=0'),
        D.prepare("SELECT COUNT(*) n FROM applications WHERE status='pending'"),
        D.prepare('SELECT * FROM usage_daily ORDER BY day DESC LIMIT 14'),
        D.prepare('SELECT id,title,impressions,clicks FROM ads ORDER BY clicks DESC LIMIT 5')]);
      return J({ users: r[0].results[0], posts: r[1].results[0].n, pending_apps: r[2].results[0].n, usage: r[3].results, top_ads: r[4].results, free_daily_limit: 100000 });
    }
    if (a === 'approve') {
      const x = await D.prepare('SELECT * FROM applications WHERE id=?').bind(B.id).first(); if (!x) return J({ error: 'none' }, 404);
      const st = B.ok ? 'approved' : 'rejected';
      const st2 = [D.prepare('UPDATE applications SET status=?,reject_reason=?,reviewed_by=?,reviewed_at=? WHERE id=?').bind(st, B.ok ? null : String(B.reason || '').slice(0, 300), me.tg_id, now(), B.id)];
      logA(env, ctx, me, (B.ok ? 'approve' : 'reject') + ' application', 'application:' + B.id, B.reason || '');
      if (B.ok) st2.push(D.prepare("UPDATE users SET role='super_admin',full_name=?,phone=?,country=?,state=?,city=?,gender=?,photo=COALESCE(?,photo) WHERE tg_id=? AND role!='admin'").bind(x.full_name, x.phone, x.country, x.state, x.city, x.gender, x.photo, x.user_id));
      await D.batch(st2);
      ctx.waitUntil(notify(env, ctx, S, x.user_id, 'apply', null, null, B.ok ? '🎉 Your membership was approved' : 'Your membership application was not approved' + (B.reason ? ': ' + B.reason : '')));
      ctx.waitUntil(tg(env, 'sendMessage', { chat_id: x.user_id, text: B.ok ? '✅ You have been approved as a Member. You can now post.' : '❌ Your application was not approved.' + (B.reason ? '\nReason: ' + B.reason : '') }));
      return J({ ok: 1 });
    }
    if (a === 'broadcast') {
      const mu = /^\/m\/[a-f0-9]+$/.test(B.media || '') ? B.media : null, kd = ['announcement', 'update', 'offer', 'notice'].includes(B.kind) ? B.kind : 'announcement', bot = !!B.bot || (!B.app && !B.bell);
      if (bot) await D.prepare('INSERT INTO broadcasts(text,post_id,media_url) VALUES(?,?,?)').bind(B.text || '', B.post_id || null, mu).run();
      if (B.app) await D.prepare('INSERT INTO messages(chat_id,user_id,text,kind) VALUES(2,?,?,?)').bind(me.tg_id, [B.text || '', mu].filter(Boolean).join('\n'), kd).run();
      if (B.bell) await D.prepare("INSERT INTO notifications(user_id,type,actor_id,post_id,text) SELECT tg_id,'announce',NULL,NULL,? FROM users WHERE is_banned=0").bind(String(B.text || '').slice(0, 140)).run(); logA(env, ctx, me, 'send broadcast', 'broadcast', B.text); return J({ ok: 1 });
    }
    const Q = k => q.get(k) || '', lim = Math.min(+Q('limit') || 20, 50), off = (+Q('page') || 0) * lim, like = v => '%' + String(v).slice(0, 40) + '%';
    if (a === 'reports' && admin) {
      const st = ['pending', 'resolved', 'dismissed'].includes(Q('status')) ? Q('status') : 'pending';
      const [r, c] = await D.batch([D.prepare(`SELECT r.*,u.full_name rname,u.username runame FROM reports r LEFT JOIN users u ON u.tg_id=r.reporter_id WHERE r.status=? ORDER BY r.id DESC LIMIT ${lim} OFFSET ${off}`).bind(st), D.prepare('SELECT status,COUNT(*) n FROM reports GROUP BY status')]);
      return J({ rows: r.results, counts: c.results });
    }
    if (a === 'report_set' && admin && post) { const st = ['resolved', 'dismissed', 'pending'].includes(B.status) ? B.status : 'resolved'; await D.prepare('UPDATE reports SET status=? WHERE id=?').bind(st, B.id).run(); logA(env, ctx, me, 'report ' + st, 'report:' + B.id, ''); return J({ ok: 1 }); }
    if (a === 'groups' && admin) return J({ rows: (await D.prepare(`SELECT c.id,c.title,c.locked,c.allow_add,c.owner_id,u.full_name oname,u.username ouname,(SELECT COUNT(*) FROM chat_members WHERE chat_id=c.id AND role IN ('member','admin','owner')) members,(SELECT COUNT(*) FROM messages WHERE chat_id=c.id AND is_deleted=0) msgs FROM chats c LEFT JOIN users u ON u.tg_id=c.owner_id WHERE c.kind='group' ORDER BY c.id DESC LIMIT ${lim} OFFSET ${off}`).all()).results });
    if (a === 'group_get' && admin) {
      const id = +Q('id'), [g, m, ms] = await D.batch([D.prepare("SELECT * FROM chats WHERE id=? AND kind='group'").bind(id), D.prepare("SELECT cm.user_id,cm.role,u.full_name FROM chat_members cm LEFT JOIN users u ON u.tg_id=cm.user_id WHERE cm.chat_id=? AND cm.role IN ('member','admin','owner') ORDER BY CASE cm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END").bind(id), D.prepare('SELECT m.id,m.text,u.full_name FROM messages m LEFT JOIN users u ON u.tg_id=m.user_id WHERE m.chat_id=? AND m.is_deleted=0 ORDER BY m.id DESC LIMIT 40').bind(id)]);
      if (!g.results[0]) return J({ error: 'none' }, 404); return J({ group: g.results[0], members: m.results, msgs: ms.results });
    }
    if (a === 'group_set' && admin && post) {
      const g = await D.prepare("SELECT * FROM chats WHERE id=? AND kind='group'").bind(+B.id).first(); if (!g) return J({ error: 'none' }, 404);
      await D.prepare('UPDATE chats SET title=?,locked=?,allow_add=? WHERE id=?').bind(String(B.title || g.title).slice(0, 40), B.locked ? 1 : 0, B.allow_add ? 1 : 0, g.id).run();
      const no = +B.owner_id; if (no && no !== g.owner_id && await D.prepare('SELECT 1 x FROM users WHERE tg_id=?').bind(no).first()) await D.batch([D.prepare("UPDATE chat_members SET role='member' WHERE chat_id=? AND role='owner'").bind(g.id), D.prepare("INSERT INTO chat_members(chat_id,user_id,role) VALUES(?,?,'owner') ON CONFLICT(chat_id,user_id) DO UPDATE SET role='owner'").bind(g.id, no), D.prepare('UPDATE chats SET owner_id=? WHERE id=?').bind(no, g.id)]);
      logA(env, ctx, me, 'edit group', 'group:' + g.id, ''); return J({ ok: 1 });
    }
    if (a === 'group_member' && admin && post) {
      if (B.op === 'add') await D.prepare("INSERT INTO chat_members(chat_id,user_id,role) VALUES(?,?,'member') ON CONFLICT(chat_id,user_id) DO UPDATE SET role=CASE WHEN role IN ('owner','admin') THEN role ELSE 'member' END").bind(+B.id, +B.user).run();
      else await D.prepare("DELETE FROM chat_members WHERE chat_id=? AND user_id=? AND role!='owner'").bind(+B.id, +B.user).run();
      return J({ ok: 1 });
    }
    if (a === 'group_del' && admin && post) { await D.batch([D.prepare("DELETE FROM messages WHERE chat_id=? AND chat_id IN (SELECT id FROM chats WHERE kind='group')").bind(+B.id), D.prepare("DELETE FROM chat_members WHERE chat_id=? AND chat_id IN (SELECT id FROM chats WHERE kind='group')").bind(+B.id), D.prepare("DELETE FROM chats WHERE id=? AND kind='group'").bind(+B.id)]); logA(env, ctx, me, 'delete group', 'group:' + B.id, ''); return J({ ok: 1 }); }
    if (a === 'stats') {
      const t0 = now(), d30 = t0 - 30 * 86400, d0 = t0 - (t0 % 86400);
      if (!admin) { const [u, ap] = await D.batch([D.prepare('SELECT COUNT(*) n FROM users'), D.prepare("SELECT COUNT(*) n FROM applications WHERE status='pending'")]); return J({ basic: true, users: u.results[0].n, pending: ap.results[0].n }); }
      const day = c => `strftime('%Y-%m-%d',${c},'unixepoch')`;
      const r = await D.batch([
        D.prepare('SELECT COUNT(*) total,COALESCE(SUM(last_seen>?1),0) active,COALESCE(SUM(created_at>=?2),0) today,COALESCE(SUM(is_banned),0) banned,COALESCE(SUM(role=\'super_admin\'),0) members FROM users').bind(t0 - 86400, d0),
        D.prepare('SELECT COUNT(*) n FROM posts WHERE is_deleted=0'), D.prepare('SELECT COUNT(*) n FROM follows'), D.prepare('SELECT COUNT(*) n FROM likes'),
        D.prepare("SELECT COALESCE(SUM(status='pending'),0) p,COALESCE(SUM(status='approved'),0) a,COALESCE(SUM(status='rejected'),0) r FROM applications"),
        D.prepare('SELECT COUNT(*) n FROM banners'), D.prepare('SELECT COUNT(*) n,COALESCE(SUM(is_active),0) a FROM ads'), D.prepare('SELECT COUNT(*) n FROM ad_companies'),
        D.prepare("SELECT COUNT(*) n,COALESCE(SUM(sent),0) s,COALESCE(SUM(failed),0) f FROM broadcasts WHERE COALESCE(target,'users')='users'"),
        D.prepare(`SELECT ${day('created_at')} d,COUNT(*) n FROM users WHERE created_at>=? GROUP BY d`).bind(d30),
        D.prepare(`SELECT ${day('created_at')} d,COUNT(*) n FROM posts WHERE created_at>=? GROUP BY d`).bind(d30),
        D.prepare(`SELECT ${day('created_at')} d,COUNT(*) n FROM likes WHERE created_at>=? GROUP BY d`).bind(d30),
        D.prepare('SELECT tg_id,full_name,username,photo,is_banned,created_at FROM users ORDER BY created_at DESC LIMIT 5'),
        D.prepare('SELECT p.id,p.type,p.caption,p.views,p.likes_count,p.created_at,u.full_name FROM posts p LEFT JOIN users u ON u.tg_id=p.author_id WHERE p.is_deleted=0 ORDER BY p.id DESC LIMIT 5'),
        D.prepare("SELECT id,full_name,photo,country,created_at FROM applications WHERE status='pending' ORDER BY id DESC LIMIT 5"),
        D.prepare('SELECT l.action,l.target,l.created_at,u.full_name FROM admin_log l LEFT JOIN users u ON u.tg_id=l.admin_id ORDER BY l.id DESC LIMIT 6'),
        D.prepare('SELECT * FROM usage_daily ORDER BY day DESC LIMIT 30'),
        D.prepare('SELECT COUNT(*) n,COALESCE(SUM(comments_count),0) c,COALESCE(SUM(views),0) v FROM posts WHERE is_deleted=0')]);
      const o = i => r[i].results;
      return J({ users: o(0)[0], posts: o(1)[0].n, follows: o(2)[0].n, likes: o(3)[0].n, apps: o(4)[0], banners: o(5)[0].n, ads: o(6)[0], companies: o(7)[0].n, bc: o(8)[0],
        s_users: o(9), s_posts: o(10), s_likes: o(11), recent_users: o(12), recent_posts: o(13), pending: o(14), logs: o(15), usage: o(16), eng: o(17)[0] });
    }
    if (a === 'users') { // user directory
      const args = []; let w = '1=1';
      if (Q('s')) { args.push(like(Q('s'))); w += ` AND (full_name LIKE ?${args.length} OR username LIKE ?${args.length} OR CAST(tg_id AS TEXT) LIKE ?${args.length})`; }
      if (Q('country')) { args.push(Q('country')); w += ` AND country=?${args.length}`; }
      if (Q('role')) { args.push(Q('role')); w += ` AND role=?${args.length}`; }
      if (Q('verified') === '1') w += ' AND is_verified=1'; if (Q('verified') === '0') w += ' AND COALESCE(is_verified,0)=0';
      if (Q('status') === 'banned') w += ' AND is_banned=1'; if (Q('status') === 'active') w += ' AND COALESCE(is_banned,0)=0';
      const o = { new: 'created_at DESC', old: 'created_at ASC', name: 'full_name COLLATE NOCASE ASC', seen: 'last_seen DESC' }[Q('sort')] || 'created_at DESC';
      const [r, c, co] = await D.batch([D.prepare(`SELECT tg_id,username,full_name,photo,country,role,is_verified,is_banned,hide_available,created_at,last_seen FROM users WHERE ${w} ORDER BY ${o} LIMIT ${lim} OFFSET ${off}`).bind(...args), D.prepare(`SELECT COUNT(*) n FROM users WHERE ${w}`).bind(...args), D.prepare("SELECT DISTINCT country FROM users WHERE country IS NOT NULL AND country!=''")]);
      return J({ rows: r.results, total: c.results[0].n, countries: co.results.map(x => x.country) });
    }
    if (a.startsWith('user/')) { // one user: everything
      const id = +a.slice(5);
      const [u, st, ap, act, ps] = await D.batch([
        D.prepare('SELECT * FROM users WHERE tg_id=?').bind(id),
        D.prepare('SELECT (SELECT COUNT(*) FROM posts WHERE author_id=?1 AND is_deleted=0) posts,(SELECT COUNT(*) FROM follows WHERE following_id=?1) followers,(SELECT COUNT(*) FROM follows WHERE follower_id=?1) following,(SELECT COALESCE(SUM(likes_count),0) FROM posts WHERE author_id=?1 AND is_deleted=0)+COALESCE((SELECT likes_boost FROM users WHERE tg_id=?1),0) likes_received,(SELECT COUNT(*) FROM likes WHERE user_id=?1) likes_given,(SELECT COUNT(*) FROM comments WHERE user_id=?1) comments,(SELECT COALESCE(SUM(views),0) FROM posts WHERE author_id=?1 AND is_deleted=0) views').bind(id),
        D.prepare('SELECT id,status,reason,reject_reason,created_at FROM applications WHERE user_id=? ORDER BY id DESC').bind(id),
        D.prepare("SELECT 'like' k,l.created_at t,p.caption x FROM likes l JOIN posts p ON p.id=l.post_id WHERE l.user_id=?1 UNION ALL SELECT 'comment',c.created_at,c.text FROM comments c WHERE c.user_id=?1 UNION ALL SELECT 'post',created_at,caption FROM posts WHERE author_id=?1 ORDER BY t DESC LIMIT 40").bind(id),
        D.prepare('SELECT id,type,caption,views,likes_count,comments_count,created_at,is_available,is_deleted FROM posts WHERE author_id=? ORDER BY id DESC LIMIT 60').bind(id)]);
      if (!u.results[0]) return J({ error: 'none' }, 404);
      return J({ user: u.results[0], stats: st.results[0], applications: ap.results, activity: act.results, posts: ps.results });
    }
    if (a === 'followers') { // followers / following list
      const id = +Q('id'), fg = Q('type') === 'following', col = fg ? 'following_id' : 'follower_id', me2 = fg ? 'follower_id' : 'following_id', sv = Q('s') ? like(Q('s')) : null;
      const r = await D.prepare(`SELECT u.tg_id,u.full_name,u.username,u.photo,u.is_verified,fl.created_at FROM follows fl JOIN users u ON u.tg_id=fl.${col} WHERE fl.${me2}=?1 AND (?2 IS NULL OR u.full_name LIKE ?2 OR u.username LIKE ?2) ORDER BY fl.created_at DESC LIMIT 100`).bind(id, sv).all();
      return J({ rows: r.results });
    }
    if (a === 'unfollow' && post) { await D.prepare('DELETE FROM follows WHERE follower_id=? AND following_id=?').bind(B.follower_id, B.following_id).run(); logA(env, ctx, me, 'remove follow', `user:${B.follower_id}->${B.following_id}`, ''); return J({ ok: 1 }); }
    if (a === 'user_delete' && admin && post) {
      const id = +B.id, u = await D.prepare('SELECT role FROM users WHERE tg_id=?').bind(id).first();
      if (!u || ['admin', 'admin2'].includes(u.role)) return J({ error: 'forbidden' }, 403);
      await D.batch([D.prepare('UPDATE posts SET likes_count=MAX(likes_count-1,0) WHERE id IN (SELECT post_id FROM likes WHERE user_id=?)').bind(id), D.prepare('DELETE FROM likes WHERE user_id=?').bind(id),
        D.prepare('DELETE FROM follows WHERE follower_id=? OR following_id=?').bind(id, id), D.prepare('UPDATE comments SET is_deleted=1 WHERE user_id=?').bind(id), D.prepare('UPDATE posts SET is_deleted=1 WHERE author_id=?').bind(id),
        D.prepare('DELETE FROM notifications WHERE user_id=? OR actor_id=?').bind(id, id), D.prepare('DELETE FROM users WHERE tg_id=?').bind(id)]);
      logA(env, ctx, me, 'delete user', 'user:' + id, ''); return J({ ok: 1 });
    }
    if (a === 'recalc' && admin && post) { // counts from the real records
      if (B.type === 'post') await D.prepare('UPDATE posts SET likes_count=(SELECT COUNT(*) FROM likes WHERE post_id=?1),comments_count=(SELECT COUNT(*) FROM comments WHERE post_id=?1 AND is_deleted=0) WHERE id=?1').bind(B.id).run();
      else await D.prepare('UPDATE users SET followers_boost=0,likes_boost=0 WHERE tg_id=?').bind(B.id).run();
      logA(env, ctx, me, 'recalculate ' + B.type, B.type + ':' + B.id, ''); return J({ ok: 1 });
    }
    if (a === 'posts' && admin) { // posts directory
      const args = []; let w = '1=1';
      if (Q('s')) { args.push(like(Q('s'))); w += ` AND (p.caption LIKE ?${args.length} OR CAST(p.id AS TEXT) LIKE ?${args.length})`; }
      if (Q('author')) { args.push(like(Q('author'))); w += ` AND (u.full_name LIKE ?${args.length} OR u.username LIKE ?${args.length} OR CAST(u.tg_id AS TEXT) LIKE ?${args.length})`; }
      if (Q('from')) { args.push(+Q('from')); w += ` AND p.created_at>=?${args.length}`; }
      if (Q('to')) { args.push(+Q('to')); w += ` AND p.created_at<?${args.length}`; }
      if (Q('type')) { args.push(Q('type')); w += ` AND p.type=?${args.length}`; }
      if (Q('avail') === '1') w += ' AND p.is_available=1'; if (Q('avail') === '0') w += ' AND p.is_available=0';
      if (Q('deleted') !== '1') w += ' AND p.is_deleted=0';
      const o = Q('sort') === 'old' ? 'p.id ASC' : Q('sort') === 'likes' ? 'p.likes_count DESC' : 'p.id DESC';
      const [r, c] = await D.batch([D.prepare(`SELECT p.id,p.type,p.caption,p.views,p.likes_count,p.comments_count,p.is_available,p.is_deleted,p.created_at,u.tg_id uid,u.full_name author_name,u.photo author_photo FROM posts p LEFT JOIN users u ON u.tg_id=p.author_id WHERE ${w} ORDER BY ${o} LIMIT ${lim} OFFSET ${off}`).bind(...args),
        D.prepare(`SELECT COUNT(*) n FROM posts p LEFT JOIN users u ON u.tg_id=p.author_id WHERE ${w}`).bind(...args)]);
      return J({ rows: r.results, total: c.results[0].n });
    }
    if (a.startsWith('post/') && admin) { // one post: media, comments, likes
      const id = +a.slice(5);
      const [p1, cm, lk, lc] = await D.batch([
        D.prepare('SELECT p.*,u.full_name author_name,u.photo author_photo,u.username author_username FROM posts p LEFT JOIN users u ON u.tg_id=p.author_id WHERE p.id=?').bind(id),
        D.prepare('SELECT c.id,c.text,c.created_at,c.user_id,u.full_name author_name,u.photo author_photo FROM comments c LEFT JOIN users u ON u.tg_id=c.user_id WHERE c.post_id=? AND c.is_deleted=0 ORDER BY c.id DESC LIMIT 100').bind(id),
        D.prepare('SELECT l.user_id,l.created_at,u.full_name,u.username,u.photo FROM likes l LEFT JOIN users u ON u.tg_id=l.user_id WHERE l.post_id=?1 AND (?2 IS NULL OR u.full_name LIKE ?2 OR u.username LIKE ?2) ORDER BY l.created_at DESC LIMIT 200').bind(id, Q('s') ? like(Q('s')) : null),
        D.prepare('SELECT COUNT(*) n FROM likes WHERE post_id=?').bind(id)]);
      if (!p1.results[0]) return J({ error: 'none' }, 404);
      const { file_id, ...pp } = p1.results[0];
      return J({ post: pp, comments: cm.results, likes: lk.results, real_likes: lc.results[0].n });
    }
    if (a === 'like_remove' && admin && post) { const r = await D.prepare('DELETE FROM likes WHERE post_id=? AND user_id=?').bind(B.post_id, B.user_id).run(); if (r.meta.changes) await D.prepare('UPDATE posts SET likes_count=MAX(likes_count-1,0) WHERE id=?').bind(B.post_id).run(); logA(env, ctx, me, 'remove like', `post:${B.post_id}`, 'user ' + B.user_id); return J({ ok: 1 }); }
    if (a === 'comment_delete' && admin && post) { const r = await D.prepare('UPDATE comments SET is_deleted=1 WHERE id=? AND is_deleted=0').bind(B.id).run(); if (r.meta.changes) await D.prepare('UPDATE posts SET comments_count=MAX(comments_count-1,0) WHERE id=(SELECT post_id FROM comments WHERE id=?)').bind(B.id).run(); logA(env, ctx, me, 'delete comment', 'comment:' + B.id, ''); return J({ ok: 1 }); }
    if (a === 'comments' && admin) {
      const args = []; let w = Q('deleted') === '1' ? '1=1' : 'c.is_deleted=0';
      if (Q('s')) { args.push(like(Q('s'))); w += ` AND c.text LIKE ?${args.length}`; }
      if (Q('post')) { args.push(+Q('post')); w += ` AND c.post_id=?${args.length}`; }
      if (Q('author')) { args.push(like(Q('author'))); w += ` AND (u.full_name LIKE ?${args.length} OR u.username LIKE ?${args.length} OR CAST(u.tg_id AS TEXT) LIKE ?${args.length})`; }
      const [r, c] = await D.batch([D.prepare(`SELECT c.id,c.text,c.post_id,c.user_id,c.created_at,c.is_deleted,u.full_name author_name,u.photo author_photo,p.caption post_caption FROM comments c LEFT JOIN users u ON u.tg_id=c.user_id LEFT JOIN posts p ON p.id=c.post_id WHERE ${w} ORDER BY c.id DESC LIMIT ${lim} OFFSET ${off}`).bind(...args),
        D.prepare(`SELECT COUNT(*) n FROM comments c LEFT JOIN users u ON u.tg_id=c.user_id WHERE ${w}`).bind(...args)]);
      return J({ rows: r.results, total: c.results[0].n });
    }
    if (a === 'apps') { // applications by status
      const args = []; let w = '1=1';
      if (['pending', 'approved', 'rejected'].includes(Q('status'))) { args.push(Q('status')); w += ` AND status=?${args.length}`; }
      if (Q('s')) { args.push(like(Q('s'))); w += ` AND (full_name LIKE ?${args.length} OR tg_username LIKE ?${args.length} OR phone LIKE ?${args.length})`; }
      const [r, c] = await D.batch([D.prepare(`SELECT id,user_id,full_name,tg_username,country,photo,status,created_at FROM applications WHERE ${w} ORDER BY id DESC LIMIT ${lim} OFFSET ${off}`).bind(...args), D.prepare('SELECT status,COUNT(*) n FROM applications GROUP BY status')]);
      return J({ rows: r.results, counts: c.results });
    }
    if (a.startsWith('app/')) {
      const ap = await D.prepare('SELECT a.*,r.full_name reviewer FROM applications a LEFT JOIN users r ON r.tg_id=a.reviewed_by WHERE a.id=?').bind(+a.slice(4)).first(); if (!ap) return J({ error: 'none' }, 404);
      const [prev, u] = await D.batch([D.prepare('SELECT id,status,reject_reason,created_at FROM applications WHERE user_id=? AND id!=? ORDER BY id DESC').bind(ap.user_id, ap.id), D.prepare('SELECT tg_id,full_name,username,photo,role FROM users WHERE tg_id=?').bind(ap.user_id)]);
      return J({ app: ap, previous: prev.results, user: u.results[0] || null });
    }
    if (a === 'admins' && admin) return J({ rows: (await D.prepare("SELECT tg_id,full_name,username,photo,role,perms,admin_disabled,last_seen,(SELECT COUNT(*) FROM admin_log WHERE admin_id=users.tg_id) actions FROM users WHERE role IN ('admin','admin2') ORDER BY role,created_at").all()).results });
    if (a === 'admin_update' && admin && post) {
      const perms = JSON.stringify((B.perms || []).filter(x => A2_AREAS.includes(x)));
      await D.prepare("UPDATE users SET perms=?,admin_disabled=? WHERE tg_id=? AND role='admin2'").bind(perms, B.disabled ? 1 : 0, B.tg_id).run();
      logA(env, ctx, me, 'update second admin', 'user:' + B.tg_id, perms + (B.disabled ? ' (disabled)' : '')); return J({ ok: 1 });
    }
    if (a === 'broadcasts') return J({ rows: (await D.prepare("SELECT id,text,media_url,status,sent,failed,cursor,created_at FROM broadcasts WHERE COALESCE(target,'users')='users' ORDER BY id DESC LIMIT 30").all()).results, users: (await D.prepare('SELECT COUNT(*) n FROM users WHERE is_banned=0').first()).n });
    if (a === 'broadcast_errors') return J({ rows: (await D.prepare('SELECT e.user_id,e.error,e.created_at,u.full_name,u.username FROM broadcast_errors e LEFT JOIN users u ON u.tg_id=e.user_id WHERE e.broadcast_id=? ORDER BY e.id DESC LIMIT 100').bind(+Q('id')).all()).results });
    if (a === 'logs' && admin) {
      const args = []; let w = '1=1';
      if (Q('s')) { args.push(like(Q('s'))); w += ` AND (l.action LIKE ?${args.length} OR l.target LIKE ?${args.length} OR l.detail LIKE ?${args.length})`; }
      if (Q('admin')) { args.push(+Q('admin')); w += ` AND l.admin_id=?${args.length}`; }
      if (Q('action')) { args.push(Q('action')); w += ` AND l.action=?${args.length}`; }
      if (Q('from')) { args.push(+Q('from')); w += ` AND l.created_at>=?${args.length}`; }
      if (Q('to')) { args.push(+Q('to')); w += ` AND l.created_at<?${args.length}`; }
      const [r, c, ad, ac] = await D.batch([D.prepare(`SELECT l.id,l.admin_id,l.action,l.target,l.detail,l.created_at,u.full_name admin_name FROM admin_log l LEFT JOIN users u ON u.tg_id=l.admin_id WHERE ${w} ORDER BY l.id DESC LIMIT ${lim} OFFSET ${off}`).bind(...args),
        D.prepare(`SELECT COUNT(*) n FROM admin_log l WHERE ${w}`).bind(...args), D.prepare('SELECT DISTINCT l.admin_id id,u.full_name name FROM admin_log l LEFT JOIN users u ON u.tg_id=l.admin_id'), D.prepare('SELECT DISTINCT action FROM admin_log')]);
      return J({ rows: r.results, total: c.results[0].n, admins: ad.results, actions: ac.results.map(x => x.action) });
    }
    if (a === 'add_member' && admin) { // make someone a member without the form
      const w = String(B.who || '').trim().replace(/^@/, ''), role = ['super_admin', 'admin2', 'user'].includes(B.role) ? B.role : 'super_admin';
      let u = /^\d+$/.test(w) ? await D.prepare('SELECT tg_id FROM users WHERE tg_id=?').bind(+w).first() : await D.prepare('SELECT tg_id FROM users WHERE LOWER(username)=?').bind(w.toLowerCase()).first();
      if (!u && /^\d+$/.test(w)) { await D.prepare('INSERT INTO users(tg_id,role) VALUES(?,?)').bind(+w, role).run(); u = { tg_id: +w }; }
      if (!u) return J({ error: 'notfound' }, 404);
      await D.prepare("UPDATE users SET role=? WHERE tg_id=? AND role!='admin'").bind(role, u.tg_id).run();
      ctx.waitUntil(notify(env, ctx, S, u.tg_id, 'role', null, null, role === 'user' ? 'Your role was updated' : '🎉 You are now a member'));
      return J({ ok: 1 });
    }
    if (a.startsWith('t/')) {
      const tb = a.slice(2); if (!TABLES.includes(tb)) return J({ error: 'table' }, 400);
      if (!admin && !A2[tb]) return J({ error: 'forbidden' }, 403);
      const pk = PK[tb] || 'id';
      if (!post) return J({ rows: await adminList(env, tb, q) });
      if (!admin) { // second admin: only the allowed fields, never delete, never touch admins
        if (B._del !== undefined && tb !== 'banners') return J({ error: 'forbidden' }, 403);
        for (const k of Object.keys(B)) if (!A2[tb].includes(k) && k !== '_del') delete B[k];
        if (!B[pk] && tb !== 'banners') return J({ error: 'bad' }, 400);
        if (tb === 'users') {
          const tgt = await D.prepare('SELECT role FROM users WHERE tg_id=?').bind(B.tg_id).first();
          if (!['user', 'super_admin'].includes(tgt?.role) || (B.role !== undefined && !['user', 'super_admin'].includes(B.role))) return J({ error: 'forbidden' }, 403);
        }
      }
      if (B._del !== undefined) await D.prepare(`DELETE FROM ${tb} WHERE ${pk}=?`).bind(B._del).run();
      else {
        if (tb === 'users' && B.tg_id != null) { // the main admin account can never be demoted or banned from here
          const t0 = await D.prepare('SELECT role FROM users WHERE tg_id=?').bind(B.tg_id).first();
          if (t0?.role === 'admin') { delete B.role; delete B.is_banned; }
        }
        const c = await cols(env, tb), k = Object.keys(B).filter(x => c.includes(x)), sets = k.filter(x => x !== pk);
        const has = B[pk] != null && await D.prepare(`SELECT 1 x FROM ${tb} WHERE ${pk}=?`).bind(B[pk]).first();
        if (has) { if (sets.length) await D.prepare(`UPDATE ${tb} SET ${sets.map(x => x + '=?').join(',')} WHERE ${pk}=?`).bind(...sets.map(x => B[x]), B[pk]).run(); }
        else await D.prepare(`INSERT INTO ${tb}(${k}) VALUES(${k.map(() => '?')})`).bind(...k.map(x => B[x])).run();
        if (tb === 'settings') { SC.t = 0; if (B.key === 'menu_button_text') ctx.waitUntil(applyMenu(env)); }
      }
      logA(env, ctx, me, (B._del !== undefined ? 'delete ' : 'update ') + tb, tb + ':' + (B[pk] ?? B._del ?? 'new'), JSON.stringify(B));
      return J({ ok: 1 });
    }
  }
  return J({ error: 'notfound' }, 404);
}

// ---------- Telegram bot (webhook) ----------
async function onUpdate(u, env) {
  if (u.my_chat_member) return onChannel(u.my_chat_member, env);
  const m = u.message; if (!m || !m.from) return;
  const S = await settings(env);
  const dummyCtx = { waitUntil: () => {} };
  const me = await getUser(env, dummyCtx, m.from);
  if (me.is_banned) return;
  const btn0 = { inline_keyboard: [[{ text: S.watch_button || '▶️ Open ' + S.app_name, web_app: { url: appUrl(env, S) } }]] };
  if (!countryOk(me, S)) return tg(env, 'sendMessage', { chat_id: m.chat.id, text: '🌍 Sorry, this service is not available in your country yet. Open the app and choose your country in your profile.', reply_markup: btn0 });
  const btn = { inline_keyboard: [[{ text: S.watch_button || '▶️ Open ' + S.app_name, web_app: { url: appUrl(env, S) } }]] };
  if (m.text === '/done') { await env.DB.prepare('DELETE FROM drafts WHERE user_id=?').bind(me.tg_id).run(); return tg(env, 'sendMessage', { chat_id: m.chat.id, text: '✅ Done.' }); }
  if ((m.text || '').startsWith('/start')) {
    return tg(env, 'sendMessage', { chat_id: m.chat.id, text: S.start_message || `Welcome to ${S.app_name}!`, reply_markup: btn });
  }
  // admin / super admin: sending a video or photo = post
  if (POSTERS.includes(me.role) && (m.video || m.photo)) {
    const type = m.video ? 'video' : 'photo', f = m.video ? m.video.file_id : m.photo[m.photo.length - 1].file_id;
    const dr = await env.DB.prepare('SELECT * FROM drafts WHERE user_id=? AND expires_at>?').bind(me.tg_id, now()).first();
    const cap = m.caption || (dr?.caption ?? ''), avail = (/#available/i.test(cap) || dr?.is_available) ? 1 : 0;
    const qm = await quotaMsg(env, me, S); if (qm) return tg(env, 'sendMessage', { chat_id: m.chat.id, text: qm });
    let f2 = f, th2 = m.video?.thumbnail?.file_id || (m.photo ? f : null), stored = false; const sid = storeId(env, S);
    if (sid) { const fw = await (await tg(env, 'forwardMessage', { chat_id: sid, from_chat_id: m.chat.id, message_id: m.message_id })).json().catch(() => null); // keep a permanent copy in the storage channel
      if (fw && fw.ok && (fw.result.video || fw.result.photo)) { stored = true; f2 = fw.result.video ? fw.result.video.file_id : fw.result.photo[fw.result.photo.length - 1].file_id; th2 = fw.result.video ? (fw.result.video.thumbnail?.file_id || null) : f2; } }
    const r = await createPost(env, me, S, { type, file_id: f2, thumb_id: th2, caption: cap.replace(/#available/gi, '').trim(), duration: m.video?.duration, is_available: avail, phone: dr?.phone, country: dr?.country, location: dr?.location });
    if (stored) await tg(env, 'deleteMessage', { chat_id: m.chat.id, message_id: m.message_id }).catch(() => {}); // only safe when a copy lives in the storage channel
    return tg(env, 'sendMessage', { chat_id: m.chat.id, text: `✅ Posted (#${r.id})` });
  }
}

// ---------- DATABASE: tables are created automatically (idempotent) ----------
// To add a table/column: add it to SCHEMA (or ALTERS), then bump SCHEMA_V by 1. No manual steps.
const SCHEMA_V = '13';
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS settings (\n  key TEXT PRIMARY KEY,\n  value TEXT\n)",
  "INSERT OR IGNORE INTO settings (key, value) VALUES\n ('app_name','Favorite'),\n ('tagline','Connect • Discover • Enjoy'),\n ('theme_primary','#7B2FF7'),\n ('theme_accent','#FFC93C'),\n ('new_badge_hours','24'),\n ('rate_limit_per_hour','100'),\n ('rate_limit_gap_seconds','1'),\n ('privacy_policy','Write your privacy policy here from the admin panel.'),\n ('terms','Write your terms here from the admin panel.'),\n ('support_contact','')",
  "CREATE TABLE IF NOT EXISTS nav_items (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  key TEXT UNIQUE,           \n  label TEXT NOT NULL,\n  icon TEXT,\n  sort_order INTEGER DEFAULT 0,\n  is_active INTEGER DEFAULT 1\n)",
  "INSERT OR IGNORE INTO nav_items (key,label,icon,sort_order) VALUES\n ('home','Home','home',1),('new','New','play',2),('available','Available','users',3),\n ('bcmb','BC MB','user-plus',4),('profile','Profile','user',5)",
  "CREATE TABLE IF NOT EXISTS users (\n  tg_id INTEGER PRIMARY KEY,\n  username TEXT,\n  full_name TEXT,\n  phone TEXT,\n  country TEXT,              \n  state TEXT,\n  city TEXT,\n  gender TEXT,\n  photo TEXT,\n  bio TEXT,\n  extra TEXT,                \n  role TEXT DEFAULT 'user',\n  is_private INTEGER DEFAULT 0,\n  is_banned INTEGER DEFAULT 0,\n  is_verified INTEGER DEFAULT 0,\n  post_limit_day INTEGER,    \n  post_limit_total INTEGER,\n  created_at INTEGER DEFAULT (strftime('%s','now')),\n  last_seen INTEGER\n)",
  "CREATE INDEX IF NOT EXISTS idx_users_role ON users(role)",
  "CREATE INDEX IF NOT EXISTS idx_users_country ON users(country, gender)",
  "CREATE TABLE IF NOT EXISTS posts (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  author_id INTEGER NOT NULL,\n  type TEXT DEFAULT 'video', \n  file_id TEXT NOT NULL,\n  thumb_id TEXT,\n  caption TEXT,\n  duration INTEGER,\n  views INTEGER DEFAULT 0,\n  likes_count INTEGER DEFAULT 0,\n  comments_count INTEGER DEFAULT 0,\n  shares_count INTEGER DEFAULT 0,\n  is_available INTEGER DEFAULT 0,  \n  is_deleted INTEGER DEFAULT 0,\n  created_at INTEGER DEFAULT (strftime('%s','now'))\n)",
  "CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(is_deleted, created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_posts_author ON posts(author_id)",
  "CREATE TABLE IF NOT EXISTS likes (\n  post_id INTEGER, user_id INTEGER, created_at INTEGER DEFAULT (strftime('%s','now')),\n  PRIMARY KEY (post_id, user_id)\n)",
  "CREATE TABLE IF NOT EXISTS comments (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  post_id INTEGER, user_id INTEGER, text TEXT,\n  is_deleted INTEGER DEFAULT 0,\n  created_at INTEGER DEFAULT (strftime('%s','now'))\n)",
  "CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id, created_at)",
  "CREATE TABLE IF NOT EXISTS follows (\n  follower_id INTEGER, following_id INTEGER, created_at INTEGER DEFAULT (strftime('%s','now')),\n  PRIMARY KEY (follower_id, following_id)\n)",
  "CREATE TABLE IF NOT EXISTS applications (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id INTEGER, full_name TEXT, tg_username TEXT, phone TEXT,\n  country TEXT, state TEXT, city TEXT, gender TEXT, photo TEXT,\n  about TEXT, reason TEXT,\n  status TEXT DEFAULT 'pending',   \n  created_at INTEGER DEFAULT (strftime('%s','now'))\n)",
  "CREATE TABLE IF NOT EXISTS form_fields (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  form TEXT,                \n  name TEXT, label TEXT, type TEXT DEFAULT 'text',\n  options TEXT, required INTEGER DEFAULT 0,\n  sort_order INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1\n)",
  "CREATE TABLE IF NOT EXISTS banners (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  page TEXT DEFAULT 'home', \n  image TEXT, link TEXT,\n  sort_order INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1\n)",
  "CREATE TABLE IF NOT EXISTS ad_companies (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL, contact TEXT, notes TEXT,\n  is_active INTEGER DEFAULT 1,\n  created_at INTEGER DEFAULT (strftime('%s','now'))\n)",
  "CREATE TABLE IF NOT EXISTS ads (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  company_id INTEGER,\n  title TEXT, text TEXT, image TEXT, link TEXT, button_text TEXT DEFAULT 'Open',\n  placement TEXT,           \n  every_n INTEGER DEFAULT 3,\n  start_at INTEGER,         \n  end_at INTEGER,           \n  max_impressions INTEGER,  \n  priority INTEGER DEFAULT 1,\n  is_active INTEGER DEFAULT 1,\n  impressions INTEGER DEFAULT 0,\n  clicks INTEGER DEFAULT 0,\n  created_at INTEGER DEFAULT (strftime('%s','now'))\n)",
  "CREATE INDEX IF NOT EXISTS idx_ads_active ON ads(is_active, placement, start_at, end_at)",
  "CREATE TABLE IF NOT EXISTS ad_stats (\n  ad_id INTEGER, day TEXT, impressions INTEGER DEFAULT 0, clicks INTEGER DEFAULT 0,\n  PRIMARY KEY (ad_id, day)\n)",
  "CREATE TABLE IF NOT EXISTS usage_daily (\n  day TEXT PRIMARY KEY, requests INTEGER DEFAULT 0, new_users INTEGER DEFAULT 0, errors INTEGER DEFAULT 0\n)",
  "CREATE TABLE IF NOT EXISTS broadcasts (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  text TEXT, post_id INTEGER, cursor INTEGER DEFAULT 0,\n  target TEXT DEFAULT 'users',  \n  sent INTEGER DEFAULT 0, failed INTEGER DEFAULT 0,\n  status TEXT DEFAULT 'running', \n  created_at INTEGER DEFAULT (strftime('%s','now'))\n)",
  "CREATE TABLE IF NOT EXISTS admin_log (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  admin_id INTEGER, action TEXT, detail TEXT,\n  created_at INTEGER DEFAULT (strftime('%s','now'))\n)",
  "CREATE TABLE IF NOT EXISTS channels (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  chat_id INTEGER UNIQUE, title TEXT, username TEXT, owner_id INTEGER,\n  is_active INTEGER DEFAULT 1,\n  created_at INTEGER DEFAULT (strftime('%s','now'))\n)",
  "INSERT OR IGNORE INTO settings (key, value) VALUES\n ('default_post_limit_day','10'),\n ('default_post_limit_total','200'),\n ('channels_enabled','1'),\n ('channel_notify','1'),\n ('channel_text','🔥 New {type} on {app}')",
  "CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, mime TEXT, data TEXT, owner_id INTEGER, created_at INTEGER DEFAULT (strftime('%s','now')))",
  "CREATE TABLE IF NOT EXISTS drafts (user_id INTEGER PRIMARY KEY, caption TEXT, is_available INTEGER DEFAULT 0, expires_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, type TEXT, actor_id INTEGER, post_id INTEGER, text TEXT, is_read INTEGER DEFAULT 0, created_at INTEGER DEFAULT (strftime('%s','now')))",
  "CREATE INDEX IF NOT EXISTS idx_notif ON notifications(user_id,id DESC)",
  "INSERT OR IGNORE INTO settings (key,value) VALUES ('menu_button_text','Open Now'),('phone_samples','Nigeria=+234 801 234 5678;Ghana=+233 24 123 4567'),('notify_dm','0'),('channel_media','0')",
  "CREATE TABLE IF NOT EXISTS broadcast_errors (id INTEGER PRIMARY KEY AUTOINCREMENT, broadcast_id INTEGER, user_id INTEGER, error TEXT, created_at INTEGER DEFAULT (strftime('%s','now')))",
  "CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, title TEXT, photo TEXT, owner_id INTEGER, locked INTEGER DEFAULT 0, allow_add INTEGER DEFAULT 0, dm_key TEXT UNIQUE, created_at INTEGER DEFAULT (strftime('%s','now')))",
  "CREATE TABLE IF NOT EXISTS chat_members (chat_id INTEGER, user_id INTEGER, role TEXT DEFAULT 'member', last_read INTEGER DEFAULT 0, PRIMARY KEY (chat_id, user_id))",
  "CREATE INDEX IF NOT EXISTS idx_cm_user ON chat_members(user_id)",
  "CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER, user_id INTEGER, text TEXT, is_deleted INTEGER DEFAULT 0, created_at INTEGER DEFAULT (strftime('%s','now')))",
  "CREATE INDEX IF NOT EXISTS idx_msg_chat ON messages(chat_id, id)",
  "CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reporter_id INTEGER, target_type TEXT, target_id INTEGER, reason TEXT, details TEXT, snapshot TEXT, status TEXT DEFAULT 'pending', created_at INTEGER DEFAULT (strftime('%s','now')))",
  "INSERT OR IGNORE INTO chats (id,kind,title,locked) VALUES (1,'public','Public Chat',0),(2,'announce','Announcements',1)",
  "INSERT OR IGNORE INTO settings (key,value) VALUES ('chat_enabled','0')",
  "INSERT OR IGNORE INTO settings (key,value) VALUES ('storage_chat_id','')",
  "CREATE TABLE IF NOT EXISTS blocks (user_id INTEGER, blocked_id INTEGER, PRIMARY KEY (user_id, blocked_id))",
  "INSERT OR IGNORE INTO settings (key,value) VALUES ('public_chat_days','30'),('allowed_countries',''),('watermark_text','')",
  "INSERT OR IGNORE INTO settings (key,value) VALUES ('tile_support_name',''),('tile_support_emoji',''),('tile_support_img',''),('tile_public_name',''),('tile_public_emoji',''),('tile_public_img',''),('tile_announce_name',''),('tile_announce_emoji',''),('tile_announce_img',''),('chat_banner_support',''),('chat_banner_public',''),('chat_banner_announce',''),('chat_nav_label',''),('chat_nav_icon','')"
];
const ALTERS = [
  "ALTER TABLE messages ADD COLUMN kind TEXT",
  "ALTER TABLE messages ADD COLUMN reply_to INTEGER",
  "ALTER TABLE users ADD COLUMN likes_boost INTEGER DEFAULT 0",
  "ALTER TABLE chats ADD COLUMN descr TEXT",
  "ALTER TABLE chats ADD COLUMN edit_info INTEGER DEFAULT 0",
  "ALTER TABLE posts ADD COLUMN extra TEXT",
  "ALTER TABLE users ADD COLUMN post_limit_day INTEGER",
  "ALTER TABLE users ADD COLUMN post_limit_total INTEGER",
  "ALTER TABLE broadcasts ADD COLUMN target TEXT DEFAULT 'users'",
  "ALTER TABLE users ADD COLUMN age INTEGER",
  "ALTER TABLE posts ADD COLUMN phone TEXT",
  "ALTER TABLE posts ADD COLUMN country TEXT",
  "ALTER TABLE posts ADD COLUMN location TEXT",
  "ALTER TABLE posts ADD COLUMN video_key TEXT",
  "ALTER TABLE posts ADD COLUMN thumb_url TEXT",
  "ALTER TABLE users ADD COLUMN followers_boost INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN hide_available INTEGER DEFAULT 0",
  "ALTER TABLE ads ADD COLUMN show_seconds INTEGER DEFAULT 5",
  "ALTER TABLE drafts ADD COLUMN phone TEXT",
  "ALTER TABLE drafts ADD COLUMN country TEXT",
  "ALTER TABLE drafts ADD COLUMN location TEXT",
  "ALTER TABLE ads ADD COLUMN kind TEXT DEFAULT 'other'",
  "ALTER TABLE ads ADD COLUMN button2_text TEXT",
  "ALTER TABLE ads ADD COLUMN cooldown_min INTEGER DEFAULT 0",
  "ALTER TABLE applications ADD COLUMN reject_reason TEXT",
  "ALTER TABLE applications ADD COLUMN reviewed_by INTEGER",
  "ALTER TABLE applications ADD COLUMN reviewed_at INTEGER",
  "ALTER TABLE users ADD COLUMN perms TEXT",
  "ALTER TABLE users ADD COLUMN admin_disabled INTEGER DEFAULT 0",
  "ALTER TABLE broadcasts ADD COLUMN media_url TEXT",
  "ALTER TABLE admin_log ADD COLUMN target TEXT",
  "UPDATE nav_items SET key=CASE id WHEN 1 THEN 'home' WHEN 2 THEN 'new' WHEN 3 THEN 'available' WHEN 4 THEN 'bcmb' WHEN 5 THEN 'profile' END WHERE id BETWEEN 1 AND 5"
]; // for existing databases; ignored if the column already exists
let READY = null;
const ready = env => READY ||= migrate(env).catch(e => { READY = null; throw e; });
async function migrate(env) {
  try { const v = await env.DB.prepare("SELECT value FROM settings WHERE key='schema_v'").first(); if (v?.value === SCHEMA_V) return; } catch {}
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  for (const a of ALTERS) { try { await env.DB.prepare(a).run(); } catch {} }
  await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('schema_v',?)").bind(SCHEMA_V).run();
}

// ---------- quota (post limits for super admins) ----------
async function quotaInfo(env, me, S) {
  if (['admin', 'admin2'].includes(me.role)) return null;
  const t = now(), d0 = t - (t % 86400); // UTC day
  const r = await env.DB.prepare('SELECT COALESCE(SUM(created_at>=?1),0) d, COALESCE(SUM(is_deleted=0),0) t FROM posts WHERE author_id=?2').bind(d0, me.tg_id).first();
  // post_limit_* on user: empty = default from settings, 0 = unlimited
  return { d: r.d, t: r.t, ld: me.post_limit_day ?? (+S.default_post_limit_day || 0), lt: me.post_limit_total ?? (+S.default_post_limit_total || 0) };
}
async function quotaMsg(env, me, S) {
  const q = await quotaInfo(env, me, S); if (!q) return null;
  if (q.ld > 0 && q.d >= q.ld) return `⛔ You've reached your daily post limit (${q.d}/${q.ld}). Try again tomorrow.`;
  if (q.lt > 0 && q.t >= q.lt) return `⛔ You've reached your total post limit (${q.t}/${q.lt}). Contact the admin.`;
  return null;
}

// ---------- channels ----------
const appUrl = (env, S) => env.APP_URL || S.app_url || ''; // leave APP_URL empty: it is taken from /setup
const cleanName = v => String(v || '').trim().replace(/^@/, '').replace(/^https?:\/\/t\.me\//, '').replace(/[\s/]+$/g, '');
const deepLink = (env, id, pre = 'p') => env.APP_SHORT_NAME
  ? `https://t.me/${cleanName(env.BOT_USERNAME)}/${cleanName(env.APP_SHORT_NAME)}?startapp=${pre}${id}`
  : `https://t.me/${cleanName(env.BOT_USERNAME)}?startapp=${pre}${id}`;
const chText = (S, type) => (S.channel_text || '🔥 New {type} on {app}').replace('{type}', type).replace('{app}', S.app_name || '');

async function onChannel(c, env) { // bot added to / removed from a channel
  if (c.chat.type !== 'channel') return;
  const n = c.new_chat_member, S = await settings(env);
  if (n.status === 'administrator' && n.can_post_messages !== false) {
    if (S.channels_enabled === '0') return;
    await env.DB.prepare(`INSERT INTO channels(chat_id,title,username,owner_id,is_active) VALUES(?1,?2,?3,?4,1)
      ON CONFLICT(chat_id) DO UPDATE SET title=?2,username=?3,is_active=1`).bind(c.chat.id, c.chat.title, c.chat.username || null, c.from.id).run();
    await tg(env, 'sendMessage', { chat_id: c.from.id, text: `✅ Channel "${c.chat.title}" connected. New posts will be announced there.` }).catch(() => {});
  } else {
    await env.DB.prepare('UPDATE channels SET is_active=0 WHERE chat_id=?').bind(c.chat.id).run();
  }
}

// Channel announcements (in batches): text + button only. No video/photo is posted in the channel.
async function channelJob(env) {
  const b = await env.DB.prepare("SELECT * FROM broadcasts WHERE status='running' AND target='channels' ORDER BY id LIMIT 1").first();
  if (!b) return;
  const N = +env.BROADCAST_BATCH || 25, S = await settings(env);
  const cs = (await env.DB.prepare('SELECT id,chat_id FROM channels WHERE id>? AND is_active=1 ORDER BY id LIMIT ?').bind(b.cursor, N).all()).results;
  if (!cs.length) return void await env.DB.prepare("UPDATE broadcasts SET status='done' WHERE id=?").bind(b.id).run();
  const p = b.post_id ? await env.DB.prepare('SELECT type,file_id,caption FROM posts WHERE id=?').bind(b.post_id).first() : null;
  const media = S.channel_media === '1' && p && p.file_id && p.type !== 'text'; // setting: send the real video/photo instead of a text notice
  const label = p?.type === 'photo' ? (S.view_button || '🖼 View Photo') : (S.watch_button || '▶️ Watch Now');
  const kb = { inline_keyboard: [[{ text: label, url: deepLink(env, b.post_id || '') }]] };
  let sent = 0, fail = 0, cur = b.cursor;
  for (const c of cs) {
    const r = media ? await tg(env, p.type === 'video' ? 'sendVideo' : 'sendPhoto', { chat_id: c.chat_id, [p.type === 'video' ? 'video' : 'photo']: p.file_id, caption: [p.caption || b.text, brandName(S, env) && '🎬 ' + brandName(S, env)].filter(Boolean).join('\n\n').slice(0, 1000), reply_markup: kb, protect_content: S.protect_content === '1' })
      : await tg(env, 'sendMessage', { chat_id: c.chat_id, text: b.text, reply_markup: kb });
    if (r.status === 429) break;
    if (r.ok) sent++; else { fail++; if ([400, 403].includes(r.status)) await env.DB.prepare('UPDATE channels SET is_active=0 WHERE id=?').bind(c.id).run(); }
    cur = c.id;
  }
  await env.DB.prepare('UPDATE broadcasts SET cursor=?,sent=sent+?,failed=failed+? WHERE id=?').bind(cur, sent, fail, b.id).run();
}

async function createPost(env, me, S, x) {
  const avail = x.is_available !== undefined ? (x.is_available ? 1 : 0) : (x.type === 'video' ? 0 : 1); // the poster's 'Available' switch decides; default: photos/descriptions yes, videos no
  const r = await env.DB.prepare('INSERT INTO posts(author_id,type,file_id,thumb_id,caption,duration,is_available,phone,country,location,video_key,thumb_url,extra) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(me.tg_id, x.type, x.file_id || '', x.thumb_id || null, String(x.caption || '').slice(0, 500), x.duration || null, avail, x.phone || null, x.country || null, x.location || null, x.video_key || null, x.thumb_url || null, x.extra || null).run();
  const id = r.meta.last_row_id;
  if (S.auto_broadcast === '1') await env.DB.prepare('INSERT INTO broadcasts(text,post_id) VALUES(?,?)').bind(S.new_video_text || '🔥 New post is out!', id).run();
  if (S.channel_notify !== '0') await env.DB.prepare("INSERT INTO broadcasts(text,post_id,target) VALUES(?,?,'channels')").bind(chText(S, x.type === 'text' ? 'post' : x.type), id).run();
  return { ok: 1, id };
}

function logA(env, ctx, me, action, target, detail) { ctx.waitUntil(env.DB.prepare('INSERT INTO admin_log(admin_id,action,target,detail) VALUES(?,?,?,?)').bind(me.tg_id, action, target || null, String(detail || '').slice(0, 300)).run()); }

// notifications (bell in the app, optionally also a Telegram message from the bot)
async function notify(env, ctx, S, uid, type, actor, postId, text) {
  if (!uid || uid === actor) return;
  if (type === 'like' || type === 'follow' || type === 'chat') { // no spam: one per person per post per hour
    const d = await env.DB.prepare('SELECT 1 x FROM notifications WHERE user_id=? AND actor_id=? AND post_id IS ? AND type=? AND created_at>?').bind(uid, actor, postId || null, type, now() - 3600).first();
    if (d) return;
  }
  await env.DB.prepare('INSERT INTO notifications(user_id,type,actor_id,post_id,text) VALUES(?,?,?,?,?)').bind(uid, type, actor || null, postId || null, text).run();
  if (S.notify_dm === '1') {
    const a = actor ? await env.DB.prepare('SELECT full_name FROM users WHERE tg_id=?').bind(actor).first() : null;
    await tg(env, 'sendMessage', { chat_id: uid, text: (a ? (a.full_name || 'Someone') + ' ' : '') + text, reply_markup: { inline_keyboard: [[{ text: S.menu_button_text || 'Open', web_app: { url: appUrl(env, S) } }]] } }).catch(() => {});
  }
}
async function notifyPost(env, ctx, S, me, postId, type, text) {
  const p = await env.DB.prepare('SELECT author_id FROM posts WHERE id=?').bind(postId).first();
  if (p) await notify(env, ctx, S, p.author_id, type, me.tg_id, postId, text);
}

// the "Open" button next to the message box in the bot chat
async function applyMenu(env) {
  const S = await settings(env);
  return tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: (S.menu_button_text || 'Open Now').slice(0, 16), web_app: { url: appUrl(env, S) } } });
}

// admin lists (30 per page, searchable; names joined so the panel never shows raw IDs)
async function adminList(env, tb, q) {
  const lim = q.get('all') ? 500 : 30, off = (+q.get('page') || 0) * 30, s = q.get('s') ? '%' + q.get('s').slice(0, 40) + '%' : null, D = env.DB, a = s ? [s] : [];
  if (tb === 'users') return (await D.prepare(`SELECT * FROM users ${s ? 'WHERE full_name LIKE ?1 OR username LIKE ?1 OR CAST(tg_id AS TEXT) LIKE ?1' : ''} ORDER BY last_seen DESC LIMIT ${lim} OFFSET ${off}`).bind(...a).all()).results;
  if (tb === 'posts') return (await D.prepare(`SELECT p.id,p.author_id,p.type,p.caption,p.phone,p.country,p.location,p.views,p.likes_count,p.comments_count,p.shares_count,p.is_available,p.is_deleted,u.full_name author_name FROM posts p LEFT JOIN users u ON u.tg_id=p.author_id ${s ? 'WHERE p.caption LIKE ?1 OR u.full_name LIKE ?1' : ''} ORDER BY p.id DESC LIMIT ${lim} OFFSET ${off}`).bind(...a).all()).results;
  if (tb === 'comments') return (await D.prepare(`SELECT c.id,c.post_id,c.user_id,c.text,c.is_deleted,u.full_name author_name FROM comments c LEFT JOIN users u ON u.tg_id=c.user_id ${s ? 'WHERE c.text LIKE ?1 OR u.full_name LIKE ?1' : ''} ORDER BY c.id DESC LIMIT ${lim} OFFSET ${off}`).bind(...a).all()).results;
  return (await D.prepare(`SELECT * FROM ${tb} ORDER BY rowid DESC LIMIT ${lim} OFFSET ${off}`).all()).results;
}

// video streaming inside the app: /v/<postId>?d=<initData>  (R2 for uploaded videos, Telegram for older ones up to 20 MB)
async function video(id, url, env, req) {
  const au = await authRaw(url.searchParams.get('d') || '', env); if (!au) return new Response('', { status: 401 });
  await ready(env);
  if ((await env.DB.prepare('SELECT is_banned FROM users WHERE tg_id=?').bind(au.id).first())?.is_banned) return new Response('', { status: 403 });
  const x = await env.DB.prepare('SELECT type,file_id,video_key FROM posts WHERE id=? AND is_deleted=0').bind(+id).first();
  if (!x || x.type !== 'video') return new Response('', { status: 404 });
  const range = req.headers.get('range');
  if (x.video_key && R2(env)) {
    const head = await R2(env).head(x.video_key); if (!head) return new Response('', { status: 404 });
    const size = head.size, m = range && /bytes=(\d*)-(\d*)/.exec(range); let start = 0, end = size - 1;
    if (m) { if (m[1] !== '') { start = +m[1]; if (m[2] !== '') end = Math.min(+m[2], size - 1); } else start = Math.max(0, size - +m[2]); }
    const o = await R2(env).get(x.video_key, { range: { offset: start, length: end - start + 1 } });
    return new Response(o.body, { status: m ? 206 : 200, headers: { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': String(end - start + 1), ...(m ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) } });
  }
  const f = await (await tg(env, 'getFile', { file_id: x.file_id })).json();
  if (!f.ok) return new Response('too big', { status: 413 }); // Telegram only serves files up to 20 MB
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`, { headers: range ? { range } : {} });
  const h = new Headers(r.headers); h.set('content-type', 'video/mp4'); h.set('accept-ranges', 'bytes');
  return new Response(r.body, { status: r.status, headers: h });
}

// thumbnail proxy: /t/<postId> (Telegram file served through the Worker, token never exposed)
async function thumb(id, env, ctx, req) {
  const cache = caches.default, hit = await cache.match(req); if (hit) return hit;
  await ready(env);
  const x = await env.DB.prepare('SELECT type,file_id,thumb_id,thumb_url,extra FROM posts WHERE id=? AND is_deleted=0').bind(+id).first(), nn = +new URL(req.url).searchParams.get('n') || 0;
  if (x?.thumb_url && !nn) return new Response(null, { status: 302, headers: { location: x.thumb_url, 'cache-control': 'public, max-age=86400' } });
  let ex = []; try { ex = JSON.parse(x?.extra || '[]'); } catch {}
  const tid = nn ? ex[nn - 1] : (x?.thumb_id || (x?.type === 'photo' ? x.file_id : null));
  if (!tid) return new Response('', { status: 404 });
  const f = await (await tg(env, 'getFile', { file_id: tid })).json();
  if (!f.ok) return new Response('', { status: 404 });
  const img = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  const ext = f.result.file_path.split('.').pop();
  const res = new Response(img.body, { headers: { 'content-type': ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg', 'cache-control': 'public, max-age=604800' } });
  ctx.waitUntil(cache.put(req, res.clone()));
  return res;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    if (p === '/setup') { // open once: /setup?key=WEBHOOK_SECRET -> sets up the webhook and tables
      if (url.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      await ready(env);
      const miss = ['BOT_TOKEN', 'WEBHOOK_SECRET', 'ADMIN_USERNAME', 'BOT_USERNAME'].filter(k => !env[k]);
      if (miss.length) return new Response('Missing variables: ' + miss.join(', '));
      await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('app_url',?)").bind(url.origin).run(); SC.t = 0;
      const r = await tg(env, 'setWebhook', { url: url.origin + '/webhook', secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'my_chat_member'] });
      const mb = await applyMenu(env);
      return new Response('DB ready\n' + await r.text() + '\n' + await mb.text() + '\nVideo storage (R2): ' + (R2(env) ? 'connected' : 'NOT connected, in-app video upload is off'));
    }
    if (p === '/webhook' && req.method === 'POST') {
      if (req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      const u = await req.json();
      ctx.waitUntil(ready(env).then(() => onUpdate(u, env)).catch(() => bump(env, 'errors')));
      return J({ ok: 1 }); // amsa nan take
    }
    if (p.startsWith('/m/')) { // uploaded images
      await ready(env);
      const x = await env.DB.prepare('SELECT mime,data FROM media WHERE id=?').bind(p.slice(3)).first();
      if (!x) return new Response('', { status: 404 });
      return new Response(Uint8Array.from(atob(x.data), c => c.charCodeAt(0)), { headers: { 'content-type': x.mime, 'cache-control': 'public, max-age=31536000, immutable' } });
    }
    if (p.startsWith('/t/')) return thumb(p.slice(3), env, ctx, req);
    if (p.startsWith('/v/')) return video(p.slice(3), url, env, req);
    if (!p.startsWith('/api/')) return env.ASSETS.fetch(req);
    try { await ready(env); return await api(req, env, ctx, p, url.searchParams); }
    catch (e) { ctx.waitUntil(bump(env, 'errors')); return J({ error: 'server' }, 500); }
  },

  // Cron every minute: broadcast in batches (respects Telegram and subrequest limits)
  async scheduled(e, env, ctx) {
    await ready(env);
    ctx.waitUntil(channelJob(env));
    if (now() % 3600 < 60) ctx.waitUntil(env.DB.prepare("DELETE FROM messages WHERE created_at<? AND chat_id IN (SELECT id FROM chats WHERE kind='support')").bind(now() - 86400).run()); // support chats vanish after 24h
    if (now() % 3600 < 60) ctx.waitUntil((async () => { const d = +((await env.DB.prepare("SELECT value FROM settings WHERE key='public_chat_days'").first())?.value) || 30; await env.DB.prepare('DELETE FROM messages WHERE chat_id=1 AND created_at<?').bind(now() - d * 86400).run(); })()); // old Public Chat messages are cleaned so the database stays small
    const b = await env.DB.prepare("SELECT * FROM broadcasts WHERE status='running' AND COALESCE(target,'users')='users' ORDER BY id LIMIT 1").first();
    if (!b) return;
    const S = await settings(env), N = +env.BROADCAST_BATCH || 25;
    const us = (await env.DB.prepare('SELECT tg_id FROM users WHERE tg_id>? AND is_banned=0 ORDER BY tg_id LIMIT ?').bind(b.cursor, N).all()).results;
    if (!us.length) return void await env.DB.prepare("UPDATE broadcasts SET status='done' WHERE id=?").bind(b.id).run();
    const kb = { inline_keyboard: [[{ text: S.watch_button || '▶️ Watch Now', web_app: { url: appUrl(env, S) } }]] };
    const ad = (await pickAds(env, ctx, 'broadcast', 1))[0];
    const text = b.text + (ad ? `\n\n📢 ${ad.title || ''} ${ad.text || ''}` : '');
    let sent = 0, fail = 0, cur = b.cursor;
    for (const x of us) {
      const r = b.media_url ? await tg(env, 'sendPhoto', { chat_id: x.tg_id, photo: appUrl(env, S) + b.media_url, caption: text.slice(0, 1000), reply_markup: kb })
        : await tg(env, 'sendMessage', { chat_id: x.tg_id, text, reply_markup: kb });
      if (r.status === 429) break; // continue on the next run
      if (r.ok) sent++; else { fail++; ctx.waitUntil(env.DB.prepare('INSERT INTO broadcast_errors(broadcast_id,user_id,error) VALUES(?,?,?)').bind(b.id, x.tg_id, String(r.status)).run()); }
      cur = x.tg_id;
    }
    await env.DB.prepare('UPDATE broadcasts SET cursor=?,sent=sent+?,failed=failed+? WHERE id=?').bind(cur, sent, fail, b.id).run();
  }
};
