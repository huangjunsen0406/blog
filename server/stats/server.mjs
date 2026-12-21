import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const HOST = process.env.STATS_HOST || '127.0.0.1';
const PORT = Number(process.env.STATS_PORT || 8081);
const DATA_FILE = process.env.STATS_DATA_FILE || path.join(__dirname, 'data', 'stats.json');
const BASE_SITE_UV = Number(process.env.STATS_BASE_SITE_UV || 15824);
const BASE_SITE_PV = Number(process.env.STATS_BASE_SITE_PV || 23305);
const PV_THROTTLE_MS = Number(process.env.STATS_PV_THROTTLE_MS || 30 * 60_000);
const FLUSH_DEBOUNCE_MS = 5_000;
const KEEP_UV_DAYS = 7;
const ALLOWED_HOSTS = new Set(
	String(process.env.STATS_ALLOWED_HOSTS || 'junsen.online,www.junsen.online')
		.split(',')
		.map((h) => h.trim().toLowerCase())
		.filter(Boolean)
);

const BOT_UA_RE =
	/bot|spider|crawl|slurp|mediapartners|headless|lighthouse|pagespeed|pingdom|uptimerobot|curl|wget|python-requests|go-http-client|httpclient|okhttp|scrapy|meta-webindexer|meta-externalagent|facebookexternalhit|facebot|bingpreview|bytespider|gptbot|oai-searchbot|chatgpt-user|claudebot|anthropic-ai|perplexitybot|ccbot|petalbot|ahrefs|semrush|mj12bot|dotbot|yandex|sogou|yisouspider|phantomjs|puppeteer|playwright|selenium|webdriver|axios|node-fetch|undici|insomnia|postman/i;
const STATIC_EXT_RE = /\.(?:js|css|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|xml|txt|json)$/i;

function extractHostname(raw) {
	if (!raw || typeof raw !== 'string') return '';
	const trimmed = raw.trim();
	if (!trimmed) return '';
	try {
		if (/^https?:\/\//i.test(trimmed)) {
			return new URL(trimmed).hostname.toLowerCase();
		}
		return new URL(`http://${trimmed}`).hostname.toLowerCase();
	} catch {
		return '';
	}
}

function isAllowedSiteRequest(req) {
	if (ALLOWED_HOSTS.size === 0) return true;
	const host = extractHostname(req.headers['x-forwarded-host'] || req.headers.host);
	if (!host || !ALLOWED_HOSTS.has(host)) return false;

	const origin = req.headers.origin;
	if (origin) {
		const originHost = extractHostname(origin);
		if (!originHost || !ALLOWED_HOSTS.has(originHost)) return false;
	}

	const referer = req.headers.referer;
	if (referer) {
		const refererHost = extractHostname(referer);
		if (!refererHost || !ALLOWED_HOSTS.has(refererHost)) return false;
	}

	return true;
}

function getTodayKey() {
	// Use Asia/Shanghai calendar date (UTC+8)
	const now = new Date(Date.now() + 8 * 3600 * 1000);
	return now.toISOString().slice(0, 10);
}

function normalizePath(raw) {
	if (typeof raw !== 'string') return '/';
	let p = raw.trim();
	if (!p) return '/';
	// Strip protocol/host if accidentally passed
	try {
		if (/^https?:\/\//i.test(p)) {
			p = new URL(p).pathname;
		}
	} catch {
		return '/';
	}
	// Strip query & hash
	p = p.split(/[?#]/)[0] || '/';
	if (!p.startsWith('/')) p = '/' + p;
	// Safe URI decode so encoded/unencoded CJK slugs map to the same key
	try {
		p = decodeURIComponent(p);
	} catch {
		// keep raw if malformed percent-encoding
	}
	// Collapse repeated slashes & remove control chars
	p = p.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\/{2,}/g, '/');
	if (p.length > 300) p = p.slice(0, 300);
	// Normalize trailing slash (keep "/" as "/", add trailing "/" to non-asset paths)
	if (p !== '/' && !STATIC_EXT_RE.test(p) && !p.endsWith('/')) {
		p += '/';
	}
	return p;
}

function loadStore() {
	fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
	const fallback = {
		version: 1,
		salt: process.env.STATS_UV_SALT || crypto.randomBytes(16).toString('hex'),
		baseSiteUv: BASE_SITE_UV,
		baseSitePv: BASE_SITE_PV,
		siteUv: 0,
		sitePv: 0,
		pages: {},
		dailyUv: {},
	};

	if (!fs.existsSync(DATA_FILE)) {
		return fallback;
	}
	try {
		const raw = fs.readFileSync(DATA_FILE, 'utf8');
		const parsed = JSON.parse(raw);
		return {
			...fallback,
			...parsed,
			pages: parsed && typeof parsed.pages === 'object' && parsed.pages ? parsed.pages : {},
			dailyUv: parsed && typeof parsed.dailyUv === 'object' && parsed.dailyUv ? parsed.dailyUv : {},
		};
	} catch (err) {
		console.error('[stats] Failed to parse stats.json, starting fresh:', err.message);
		return fallback;
	}
}

const store = loadStore();
const dailyUvSets = new Map();
for (const [day, list] of Object.entries(store.dailyUv)) {
	if (Array.isArray(list)) {
		dailyUvSets.set(day, new Set(list));
	}
}

// Sliding throttle map: `${ipHash}:${pagePath}` -> timestamp
const recentHits = new Map();
let dirty = false;
let flushTimer = null;

function pruneOldDailyUv(today) {
	const cutoff = new Date(today + 'T00:00:00Z').getTime() - KEEP_UV_DAYS * 86400_000;
	for (const day of [...dailyUvSets.keys()]) {
		const ts = Date.parse(day + 'T00:00:00Z');
		if (!Number.isFinite(ts) || ts < cutoff) {
			dailyUvSets.delete(day);
		}
	}
}

function pruneRecentHits(now) {
	if (recentHits.size < 5000) return;
	for (const [k, ts] of recentHits.entries()) {
		if (now - ts > PV_THROTTLE_MS) {
			recentHits.delete(k);
		}
	}
}

function flushSync() {
	if (!dirty) return;
	try {
		const dailyUvObj = {};
		for (const [day, set] of dailyUvSets.entries()) {
			dailyUvObj[day] = [...set];
		}
		const payload = JSON.stringify(
			{
				version: store.version,
				salt: store.salt,
				baseSiteUv: store.baseSiteUv,
				baseSitePv: store.baseSitePv,
				siteUv: store.siteUv,
				sitePv: store.sitePv,
				pages: store.pages,
				dailyUv: dailyUvObj,
				updatedAt: new Date().toISOString(),
			},
			null,
			2
		);
		const tmpFile = `${DATA_FILE}.tmp.${process.pid}`;
		fs.writeFileSync(tmpFile, payload, 'utf8');
		fs.renameSync(tmpFile, DATA_FILE);
		dirty = false;
	} catch (err) {
		console.error('[stats] Failed to flush stats.json:', err);
	}
}

function scheduleFlush() {
	dirty = true;
	if (flushTimer) return;
	flushTimer = setTimeout(() => {
		flushTimer = null;
		flushSync();
	}, FLUSH_DEBOUNCE_MS);
	if (typeof flushTimer.unref === 'function') {
		flushTimer.unref();
	}
}

function getClientIp(req) {
	const xRealIp = req.headers['x-real-ip'];
	if (typeof xRealIp === 'string' && xRealIp.trim()) {
		return xRealIp.trim();
	}
	const xff = req.headers['x-forwarded-for'];
	if (typeof xff === 'string' && xff.trim()) {
		return xff.split(',')[0].trim();
	}
	return req.socket?.remoteAddress || 'unknown';
}

function hasUvCookie(req) {
	const cookie = req.headers.cookie;
	if (!cookie) return false;
	return /(?:^|;\s*)junsen_uv=1(?:;|$)/.test(cookie);
}

function hashVisitor(ip, ua) {
	return crypto
		.createHash('sha256')
		.update(`${store.salt}|${ip}|${ua.slice(0, 200)}`)
		.digest('hex')
		.slice(0, 16);
}

function getStatsResponse(pagePath) {
	return {
		site_uv: store.baseSiteUv + store.siteUv,
		site_pv: store.baseSitePv + store.sitePv,
		page_pv: store.pages[pagePath] || 0,
		path: pagePath,
	};
}

function readJsonBody(req, maxBytes = 4096) {
	return new Promise((resolve) => {
		let size = 0;
		const chunks = [];
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size <= maxBytes) chunks.push(chunk);
		});
		req.on('end', () => {
			if (!chunks.length || size > maxBytes) return resolve({});
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			} catch {
				resolve({});
			}
		});
		req.on('error', () => resolve({}));
	});
}

function sendJson(res, status, data, extraHeaders = {}) {
	const body = JSON.stringify(data);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store, no-cache, must-revalidate',
		...extraHeaders,
	});
	res.end(body);
}

const server = http.createServer(async (req, res) => {
	const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
	const pathname = parsedUrl.pathname;

	if (req.method === 'OPTIONS') {
		res.writeHead(204);
		res.end();
		return;
	}

	if (req.method === 'GET' && pathname === '/health') {
		sendJson(res, 200, {
			ok: true,
			uptime: Math.round(process.uptime()),
			pvThrottleMs: PV_THROTTLE_MS,
			totalPages: Object.keys(store.pages).length,
			site_uv: store.baseSiteUv + store.siteUv,
			site_pv: store.baseSitePv + store.sitePv,
		});
		return;
	}

	if (req.method === 'GET' && (pathname === '/' || pathname === '/stats' || pathname === '/api/stats')) {
		const pagePath = normalizePath(parsedUrl.searchParams.get('path') || '/');
		sendJson(res, 200, getStatsResponse(pagePath));
		return;
	}

	if (req.method === 'POST' && (pathname === '/' || pathname === '/hit' || pathname === '/api/stats')) {
		const body = await readJsonBody(req);
		const pagePath = normalizePath(body.path || parsedUrl.searchParams.get('path') || '/');
		const ua = String(req.headers['user-agent'] || '');
		const isBot = !ua || BOT_UA_RE.test(ua);
		const isStaticAsset = STATIC_EXT_RE.test(pagePath);
		const isAllowedHost = isAllowedSiteRequest(req);

		const extraHeaders = {};

		if (!isBot && !isStaticAsset && isAllowedHost) {
			const now = Date.now();
			const ip = getClientIp(req);
			const visitorHash = hashVisitor(ip, ua);
			const today = getTodayKey();

			// 1. Site UV (first-party cookie + daily IP/UA hash)
			let todaySet = dailyUvSets.get(today);
			if (!todaySet) {
				todaySet = new Set();
				dailyUvSets.set(today, todaySet);
				pruneOldDailyUv(today);
			}
			const cookieSeen = hasUvCookie(req);
			if (!cookieSeen && !todaySet.has(visitorHash)) {
				store.siteUv += 1;
				todaySet.add(visitorHash);
				dirty = true;
			}
			if (!cookieSeen) {
				const isHttps = req.headers['x-forwarded-proto'] === 'https';
				extraHeaders['Set-Cookie'] =
					`junsen_uv=1; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${isHttps ? '; Secure' : ''}`;
			}

			// 2. Site PV & Page PV (per-visitor per-page 30-min cooldown)
			const throttleKey = `${visitorHash}:${pagePath}`;
			const lastHit = recentHits.get(throttleKey) || 0;
			if (now - lastHit >= PV_THROTTLE_MS) {
				recentHits.set(throttleKey, now);
				pruneRecentHits(now);
				store.sitePv += 1;
				store.pages[pagePath] = (store.pages[pagePath] || 0) + 1;
				scheduleFlush();
			} else if (dirty) {
				scheduleFlush();
			}
		}

		sendJson(res, 200, getStatsResponse(pagePath), extraHeaders);
		return;
	}

	sendJson(res, 404, { error: 'Not Found' });
});

function shutdown(signal) {
	console.log(`[stats] Received ${signal}, flushing data...`);
	if (flushTimer) {
		clearTimeout(flushTimer);
		flushTimer = null;
	}
	flushSync();
	server.close(() => process.exit(0));
	setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Ensure initial data file exists on boot
dirty = true;
flushSync();

server.listen(PORT, HOST, () => {
	console.log(
		`[stats] Listening on http://${HOST}:${PORT} (data: ${DATA_FILE}, base UV=${store.baseSiteUv}, PV=${store.baseSitePv})`
	);
});
