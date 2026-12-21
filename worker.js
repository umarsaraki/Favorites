// Favorite - Cloudflare Worker (Telegram webhook + Mini App API + Admin + Ads + Broadcast)
// Secrets: BOT_TOKEN, WEBHOOK_SECRET   Vars: ADMIN_USERNAME, APP_URL, BOT_USERNAME, BROADCAST_BATCH
const enc = new TextEncoder();
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
const POSTERS = ['admin', 'admin2', 'super_admin'];
const A2 = { users: ['tg_id', 'is_banned', 'role'], posts: ['id', 'is_deleted', 'is_available'], comments: ['id', 'is_deleted'], applications: ['id', 'status'] }; // what a second admin may change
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

// ---------- API ----------
async function api(req, env, ctx, p, q) {
  const gu = await auth(req, env);
  if (!gu) return J({ error: 'auth' }, 401);
  const me = await getUser(env, ctx, gu);
  if (me.is_banned) return J({ error: 'banned' }, 403);
  const S = await settings(env);
  const admin = me.role === 'admin';
  const post = req.method === 'POST';
  if (p.startsWith('/api/vup/')) { // chunked video upload to R2 (any size); parts are not rate limited
    if (!env.VIDEOS) return J({ error: 'no_r2' }, 501);
    if (!POSTERS.includes(me.role)) return J({ error: 'forbidden' }, 403);
    if (p === '/api/vup/init') { const key = 'v/' + crypto.randomUUID().replace(/-/g, '') + '.mp4'; const mp = await env.VIDEOS.createMultipartUpload(key, { httpMetadata: { contentType: 'video/mp4' } }); return J({ key, uploadId: mp.uploadId }); }
    const key = q.get('key') || ''; if (!/^v\/[a-f0-9]+\.mp4$/.test(key)) return J({ error: 'bad' }, 400);
    const mp = env.VIDEOS.resumeMultipartUpload(key, q.get('uploadId'));
    if (p === '/api/vup/part') { const part = await mp.uploadPart(+q.get('n'), await req.arrayBuffer()); return J({ etag: part.etag }); }
    if (p === '/api/vup/done') { await mp.complete((await req.json()).parts); return J({ ok: 1 }); }
  }
  if (!admin && p !== '/api/view' && !rl(me.tg_id, S, post)) return J({ error: 'slow' }, 429);
  ctx.waitUntil(bump(env, 'requests'));
  const B = post ? await req.json().catch(() => ({})) : {};
  const D = env.DB, t = now();

  if (p === '/api/bootstrap') {
    const [nav, ban, f, un] = await D.batch([
      D.prepare('SELECT key,label,icon FROM nav_items WHERE is_active=1 ORDER BY sort_order'),
      D.prepare('SELECT id,page,image,link FROM banners WHERE is_active=1 ORDER BY sort_order'),
      D.prepare('SELECT * FROM form_fields WHERE is_active=1 ORDER BY sort_order'),
      D.prepare('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND is_read=0').bind(me.tg_id)]);
    const { privacy_policy, terms, ...pub } = S;
    return J({ settings: pub, nav: nav.results, banners: ban.results, fields: f.results, me, bot: env.BOT_USERNAME, unread: un.results[0].n, r2: !!env.VIDEOS, quota: me.role === 'super_admin' ? await quotaInfo(env, me, S) : null });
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
    const rows = (await D.prepare(`SELECT p.id,p.author_id,p.type,p.caption,p.duration,p.views,p.likes_count,p.comments_count,p.shares_count,p.created_at,p.phone,p.location,p.country pcountry,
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
    await tg(env, m, { chat_id: me.tg_id, [x.type === 'photo' ? 'photo' : 'video']: x.file_id, caption: x.caption || '', protect_content: S.protect_content === '1' });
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
    const u = await D.prepare('SELECT tg_id,username,full_name,photo,country,state,city,gender,bio,extra,role,is_private,is_verified,age,created_at,followers_boost FROM users WHERE tg_id=?').bind(id).first();
    if (!u) return J({ error: 'none' }, 404);
    if (u.is_private && id !== me.tg_id && !admin) return J({ error: 'private' }, 403);
    const [a, b, c, d, e, g] = await D.batch([
      D.prepare('SELECT COUNT(*) n FROM follows WHERE following_id=?').bind(id), D.prepare('SELECT COUNT(*) n FROM posts WHERE author_id=? AND is_deleted=0').bind(id),
      D.prepare('SELECT COUNT(*) n FROM follows WHERE follower_id=? AND following_id=?').bind(me.tg_id, id),
      D.prepare('SELECT id,type,caption,views,likes_count,comments_count,shares_count,created_at,phone,location,country,EXISTS(SELECT 1 FROM likes l WHERE l.post_id=posts.id AND l.user_id=?) liked FROM posts WHERE author_id=? AND is_deleted=0 ORDER BY id DESC LIMIT 60').bind(me.tg_id, id),
      D.prepare('SELECT (SELECT COUNT(*) FROM likes WHERE user_id=?1)+(SELECT COUNT(*) FROM comments WHERE user_id=?1) n').bind(id),
      D.prepare('SELECT COALESCE(SUM(likes_count),0) n FROM posts WHERE author_id=? AND is_deleted=0').bind(id)]);
    return J({ user: u, followers: a.results[0].n + (u.followers_boost || 0), likes: g.results[0].n, posts_count: b.results[0].n, following: !!c.results[0].n, posts: d.results, activity: e.results[0].n });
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
    if (B.kind !== 'avatar' && !admin) return J({ error: 'forbidden' }, 403); // banners/ads: main admin only
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    await D.prepare('INSERT INTO media(id,mime,data,owner_id) VALUES(?,?,?,?)').bind(id, m[1], m[2], me.tg_id).run();
    return J({ url: '/m/' + id });
  }
  const poster = POSTERS.includes(me.role);
  if (p === '/api/post' && post) { // photo post or description-only post
    if (!poster) return J({ error: 'forbidden' }, 403);
    const qm = await quotaMsg(env, me, S); if (qm) return J({ error: 'limit', msg: qm }, 403);
    const meta = { caption: B.caption, phone: String(B.phone || '').slice(0, 40), country: B.country, location: String(B.location || '').slice(0, 80) };
    if (!B.data) {
      if (!String(B.caption || '').trim()) return J({ error: 'empty' }, 400);
      return J(await createPost(env, me, S, { type: 'text', ...meta }));
    }
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(B.data || ''); if (!m) return J({ error: 'bad' }, 400);
    const fd = new FormData(); fd.append('chat_id', String(me.tg_id)); fd.append('caption', '✅ Photo posted');
    fd.append('photo', new Blob([Uint8Array.from(atob(m[2]), c => c.charCodeAt(0))], { type: m[1] }), 'photo.jpg');
    const r = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: 'POST', body: fd })).json();
    if (!r.ok) return J({ error: 'tg' }, 502);
    const f = r.result.photo[r.result.photo.length - 1].file_id;
    return J(await createPost(env, me, S, { type: 'photo', file_id: f, thumb_id: f, ...meta }));
  }
  if (p === '/api/post/video' && post) { // video uploaded from the app to R2
    if (!poster || !env.VIDEOS) return J({ error: 'forbidden' }, 403);
    const qm = await quotaMsg(env, me, S); if (qm) return J({ error: 'limit', msg: qm }, 403);
    if (!/^v\/[a-f0-9]+\.mp4$/.test(B.key || '')) return J({ error: 'bad' }, 400);
    let thumb_url = null; const m = /^data:image\/jpeg;base64,(.+)$/.exec(B.thumb || '');
    if (m && m[1].length < 1.5e6) { const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20); await D.prepare('INSERT INTO media(id,mime,data,owner_id) VALUES(?,?,?,?)').bind(id, 'image/jpeg', m[1], me.tg_id).run(); thumb_url = '/m/' + id; }
    return J(await createPost(env, me, S, { type: 'video', video_key: B.key, thumb_url, duration: Math.round(+B.duration || 0) || null, caption: B.caption, phone: String(B.phone || '').slice(0, 40), country: B.country, location: String(B.location || '').slice(0, 80) }));
  }
  if (p === '/api/draft' && post) { // big videos can still be sent in the bot chat
    if (!poster) return J({ error: 'forbidden' }, 403);
    const qm = await quotaMsg(env, me, S); if (qm) return J({ error: 'limit', msg: qm }, 403);
    await D.prepare('INSERT OR REPLACE INTO drafts(user_id,caption,is_available,expires_at,phone,country,location) VALUES(?,?,?,?,?,?,?)')
      .bind(me.tg_id, String(B.caption || '').slice(0, 500), 0, t + 1800, String(B.phone || '').slice(0, 40), B.country || null, String(B.location || '').slice(0, 80)).run();
    ctx.waitUntil(tg(env, 'sendMessage', { chat_id: me.tg_id, text: '🎬 Send your video(s) now. They will be posted with your description, phone and location. Send /done when finished.' }));
    return J({ ok: 1 });
  }
  if (p === '/api/view' && post) { ctx.waitUntil(D.prepare('UPDATE posts SET views=views+1 WHERE id=? AND is_deleted=0').bind(B.id).run()); return J({ ok: 1 }); }
  if (p === '/api/notifs') {
    const items = (await D.prepare("SELECT n.id,n.type,n.actor_id,n.post_id,n.text,n.is_read,n.created_at,CASE WHEN u.is_private=1 THEN 'Someone' ELSE u.full_name END actor_name,CASE WHEN u.is_private=1 THEN NULL ELSE u.photo END actor_photo FROM notifications n LEFT JOIN users u ON u.tg_id=n.actor_id WHERE n.user_id=? ORDER BY n.id DESC LIMIT 40").bind(me.tg_id).all()).results;
    ctx.waitUntil(D.prepare('UPDATE notifications SET is_read=1 WHERE user_id=? AND is_read=0').bind(me.tg_id).run());
    return J({ items });
  }

  // ---------- ADMIN (main admin only) ----------
  if (p.startsWith('/api/admin/')) {
    if (!admin && me.role !== 'admin2') return J({ error: 'forbidden' }, 403);
    const a = p.slice(11);
    if (!admin && !(a === 'approve' || a.startsWith('t/'))) return J({ error: 'forbidden' }, 403); // second admin: moderation only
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
      const st2 = [D.prepare('UPDATE applications SET status=? WHERE id=?').bind(st, B.id)];
      if (B.ok) st2.push(D.prepare("UPDATE users SET role='super_admin',full_name=?,phone=?,country=?,state=?,city=?,gender=?,photo=COALESCE(?,photo) WHERE tg_id=? AND role!='admin'").bind(x.full_name, x.phone, x.country, x.state, x.city, x.gender, x.photo, x.user_id));
      await D.batch(st2);
      ctx.waitUntil(notify(env, ctx, S, x.user_id, 'apply', null, null, B.ok ? '🎉 Your membership was approved' : 'Your membership application was not approved'));
      ctx.waitUntil(tg(env, 'sendMessage', { chat_id: x.user_id, text: B.ok ? '✅ You have been approved as a Member. You can now post.' : '❌ Your application was not approved.' }));
      return J({ ok: 1 });
    }
    if (a === 'broadcast') {
      await D.prepare('INSERT INTO broadcasts(text,post_id) VALUES(?,?)').bind(B.text || '', B.post_id || null).run(); return J({ ok: 1 });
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
        if (B._del !== undefined) return J({ error: 'forbidden' }, 403);
        for (const k of Object.keys(B)) if (!A2[tb].includes(k)) delete B[k];
        if (!B[pk]) return J({ error: 'bad' }, 400);
        if (tb === 'users') {
          const tgt = await D.prepare('SELECT role FROM users WHERE tg_id=?').bind(B.tg_id).first();
          if (!['user', 'super_admin'].includes(tgt?.role) || (B.role !== undefined && !['user', 'super_admin'].includes(B.role))) return J({ error: 'forbidden' }, 403);
        }
      }
      if (B._del !== undefined) await D.prepare(`DELETE FROM ${tb} WHERE ${pk}=?`).bind(B._del).run();
      else {
        const c = await cols(env, tb), k = Object.keys(B).filter(x => c.includes(x));
        const set = k.filter(x => x !== pk).map(x => `${x}=excluded.${x}`).join(',');
        await D.prepare(`INSERT INTO ${tb}(${k}) VALUES(${k.map(() => '?')}) ON CONFLICT(${pk}) DO ${set ? 'UPDATE SET ' + set : 'NOTHING'}`).bind(...k.map(x => B[x])).run();
        if (tb === 'settings') { SC.t = 0; if (B.key === 'menu_button_text') ctx.waitUntil(applyMenu(env)); }
      }
      ctx.waitUntil(D.prepare('INSERT INTO admin_log(admin_id,action,detail) VALUES(?,?,?)').bind(me.tg_id, tb, JSON.stringify(B).slice(0, 300)).run());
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
    const r = await createPost(env, me, S, { type, file_id: f, thumb_id: m.video?.thumbnail?.file_id || (m.photo ? f : null), caption: cap.replace(/#available/gi, '').trim(), duration: m.video?.duration, is_available: avail, phone: dr?.phone, country: dr?.country, location: dr?.location });
    return tg(env, 'sendMessage', { chat_id: m.chat.id, text: `✅ Posted (#${r.id})` });
  }
}

// ---------- DATABASE: tables are created automatically (idempotent) ----------
// To add a table/column: add it to SCHEMA (or ALTERS), then bump SCHEMA_V by 1. No manual steps.
const SCHEMA_V = '5';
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
  "INSERT OR IGNORE INTO settings (key,value) VALUES ('menu_button_text','Open Now'),('phone_samples','Nigeria=+234 801 234 5678;Ghana=+233 24 123 4567'),('notify_dm','0'),('channel_media','0')"
];
const ALTERS = [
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
const deepLink = (env, id) => env.APP_SHORT_NAME
  ? `https://t.me/${env.BOT_USERNAME}/${env.APP_SHORT_NAME}?startapp=p${id}`
  : `https://t.me/${env.BOT_USERNAME}?startapp=p${id}`;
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
    const r = media ? await tg(env, p.type === 'video' ? 'sendVideo' : 'sendPhoto', { chat_id: c.chat_id, [p.type === 'video' ? 'video' : 'photo']: p.file_id, caption: (p.caption || b.text).slice(0, 900), reply_markup: kb })
      : await tg(env, 'sendMessage', { chat_id: c.chat_id, text: b.text, reply_markup: kb });
    if (r.status === 429) break;
    if (r.ok) sent++; else { fail++; if ([400, 403].includes(r.status)) await env.DB.prepare('UPDATE channels SET is_active=0 WHERE id=?').bind(c.id).run(); }
    cur = c.id;
  }
  await env.DB.prepare('UPDATE broadcasts SET cursor=?,sent=sent+?,failed=failed+? WHERE id=?').bind(cur, sent, fail, b.id).run();
}

async function createPost(env, me, S, x) {
  const avail = x.type === 'video' ? (x.is_available ? 1 : 0) : 1; // photos and description posts always appear in Available (photos also in Home)
  const r = await env.DB.prepare('INSERT INTO posts(author_id,type,file_id,thumb_id,caption,duration,is_available,phone,country,location,video_key,thumb_url) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(me.tg_id, x.type, x.file_id || '', x.thumb_id || null, String(x.caption || '').slice(0, 500), x.duration || null, avail, x.phone || null, x.country || null, x.location || null, x.video_key || null, x.thumb_url || null).run();
  const id = r.meta.last_row_id;
  if (S.auto_broadcast === '1') await env.DB.prepare('INSERT INTO broadcasts(text,post_id) VALUES(?,?)').bind(S.new_video_text || '🔥 New post is out!', id).run();
  if (S.channel_notify !== '0') await env.DB.prepare("INSERT INTO broadcasts(text,post_id,target) VALUES(?,?,'channels')").bind(chText(S, x.type === 'text' ? 'post' : x.type), id).run();
  return { ok: 1, id };
}

// notifications (bell in the app, optionally also a Telegram message from the bot)
async function notify(env, ctx, S, uid, type, actor, postId, text) {
  if (!uid || uid === actor) return;
  if (type === 'like' || type === 'follow') { // no spam: one per person per post per hour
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
  if (!await authRaw(url.searchParams.get('d') || '', env)) return new Response('', { status: 401 });
  await ready(env);
  const x = await env.DB.prepare('SELECT type,file_id,video_key FROM posts WHERE id=? AND is_deleted=0').bind(+id).first();
  if (!x || x.type !== 'video') return new Response('', { status: 404 });
  const range = req.headers.get('range');
  if (x.video_key && env.VIDEOS) {
    const head = await env.VIDEOS.head(x.video_key); if (!head) return new Response('', { status: 404 });
    const size = head.size, m = range && /bytes=(\d*)-(\d*)/.exec(range); let start = 0, end = size - 1;
    if (m) { if (m[1] !== '') { start = +m[1]; if (m[2] !== '') end = Math.min(+m[2], size - 1); } else start = Math.max(0, size - +m[2]); }
    const o = await env.VIDEOS.get(x.video_key, { range: { offset: start, length: end - start + 1 } });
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
  const x = await env.DB.prepare('SELECT thumb_id,thumb_url FROM posts WHERE id=? AND is_deleted=0').bind(+id).first();
  if (x?.thumb_url) return new Response(null, { status: 302, headers: { location: x.thumb_url, 'cache-control': 'public, max-age=86400' } });
  if (!x?.thumb_id) return new Response('', { status: 404 });
  const f = await (await tg(env, 'getFile', { file_id: x.thumb_id })).json();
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
      return new Response('DB ready\n' + await r.text() + '\n' + await mb.text());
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
      const r = await tg(env, 'sendMessage', { chat_id: x.tg_id, text, reply_markup: kb });
      if (r.status === 429) break; // continue on the next run
      r.ok ? sent++ : fail++; cur = x.tg_id;
    }
    await env.DB.prepare('UPDATE broadcasts SET cursor=?,sent=sent+?,failed=failed+? WHERE id=?').bind(cur, sent, fail, b.id).run();
  }
};
