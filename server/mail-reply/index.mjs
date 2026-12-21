import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import {
	loadEnvFile,
	extractCommentId,
	stripQuotedReply,
	isReplySubject,
	plainTextToHtml,
	md5,
} from './parser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnvFile(path.join(__dirname, '.env'));

const IMAP_HOST = process.env.IMAP_HOST || 'imap.qq.com';
const IMAP_PORT = Number(process.env.IMAP_PORT || 993);
const IMAP_USER = (process.env.IMAP_USER || '').trim();
const IMAP_PASS = (process.env.IMAP_PASS || '').trim();
const BLOGGER_EMAIL = (process.env.BLOGGER_EMAIL || IMAP_USER).trim().toLowerCase();
const BLOGGER_NICK = (process.env.BLOGGER_NICK || 'junsen').trim();
const BLOGGER_LINK = (process.env.BLOGGER_LINK || 'https://junsen.online/').trim();
const SITE_HOST = (process.env.SITE_HOST || 'junsen.online').trim().toLowerCase();
const TWIKOO_URL = (process.env.TWIKOO_URL || 'http://127.0.0.1:8080/').trim();
const TWIKOO_ADMIN_PASSWORD = (process.env.TWIKOO_ADMIN_PASSWORD || '').trim();
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 15_000);
const DELETE_PROCESSED_REPLY = process.env.DELETE_PROCESSED_REPLY !== 'false';
const STATE_FILE = process.env.MAIL_REPLY_STATE_FILE || path.join(__dirname, 'data', 'state.json');

if (!IMAP_USER || !IMAP_PASS || !TWIKOO_ADMIN_PASSWORD) {
	console.error(
		'[mail-reply] Missing required env vars (IMAP_USER, IMAP_PASS, TWIKOO_ADMIN_PASSWORD). Please configure .env first.'
	);
	process.exit(1);
}

function loadState() {
	fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
	if (!fs.existsSync(STATE_FILE)) {
		return { lastUid: 0, processedIds: [] };
	}
	try {
		const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
		return {
			lastUid: Number(parsed.lastUid || 0),
			processedIds: Array.isArray(parsed.processedIds) ? parsed.processedIds : [],
		};
	} catch {
		return { lastUid: 0, processedIds: [] };
	}
}

const state = loadState();
const processedIdSet = new Set(state.processedIds);

function saveState() {
	const ids = [...processedIdSet].slice(-500);
	const payload = JSON.stringify(
		{
			lastUid: state.lastUid,
			processedIds: ids,
			updatedAt: new Date().toISOString(),
		},
		null,
		2
	);
	const tmp = `${STATE_FILE}.tmp.${process.pid}`;
	fs.writeFileSync(tmp, payload, 'utf8');
	fs.renameSync(tmp, STATE_FILE);
}

async function callTwikoo(payload) {
	const res = await fetch(TWIKOO_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(payload),
	});
	if (!res.ok) {
		throw new Error(`Twikoo HTTP ${res.status}`);
	}
	return res.json();
}

let cachedAccessToken = null;

async function resolveAdminToken() {
	if (cachedAccessToken) return cachedAccessToken;
	// Try both md5(rawPassword) (matching Twikoo web UI registration) and rawPassword
	const candidates = [md5(TWIKOO_ADMIN_PASSWORD), TWIKOO_ADMIN_PASSWORD];
	for (const candidate of candidates) {
		const res = await callTwikoo({ event: 'LOGIN', password: candidate });
		if (res && res.code === 0) {
			cachedAccessToken = candidate;
			return cachedAccessToken;
		}
	}
	throw new Error('Twikoo admin LOGIN failed — please verify TWIKOO_ADMIN_PASSWORD in .env');
}

async function findParentCommentById(commentId) {
	const accessToken = await resolveAdminToken();
	const per = 100;
	for (let page = 1; page <= 50; page++) {
		const res = await callTwikoo({
			event: 'COMMENT_GET_FOR_ADMIN',
			accessToken,
			per,
			page,
			type: 'VISIBLE',
		});
		if (res.code === 1001) {
			cachedAccessToken = null;
			throw new Error('Twikoo admin token expired/invalid');
		}
		const list = Array.isArray(res.data) ? res.data : [];
		const found = list.find((item) => item._id === commentId || item.id === commentId);
		if (found) return found;
		if (list.length < per) break;
	}
	return null;
}

async function submitReplyToTwikoo(parent, replyText) {
	const accessToken = await resolveAdminToken();
	const parentId = parent._id || parent.id;
	const rootId = parent.rid || parentId;
	const commentHtml = plainTextToHtml(replyText);

	const res = await callTwikoo({
		event: 'COMMENT_SUBMIT',
		accessToken,
		url: parent.url,
		href: parent.href || `https://${SITE_HOST}${parent.url}`,
		nick: BLOGGER_NICK,
		mail: BLOGGER_EMAIL,
		link: BLOGGER_LINK,
		pid: parentId,
		rid: rootId,
		comment: commentHtml,
		markdown: replyText,
		ua: 'Twikoo-Mail-Reply/1.0',
	});

	if (res.code !== 0) {
		throw new Error(`COMMENT_SUBMIT failed: ${JSON.stringify(res)}`);
	}
	return res;
}

function getFromAddresses(parsed) {
	const list = parsed?.from?.value || [];
	return list.map((item) => String(item.address || '').trim().toLowerCase()).filter(Boolean);
}

async function handleEmail(client, uid, rawSource) {
	const parsed = await simpleParser(rawSource);
	const msgId = parsed.messageId || `uid:${uid}`;
	if (processedIdSet.has(msgId)) {
		return;
	}

	const subject = String(parsed.subject || '').trim();
	const fromAddrs = getFromAddresses(parsed);
	const isFromBlogger = fromAddrs.includes(BLOGGER_EMAIL);
	const hasReplySignal = isReplySubject(subject) || Boolean(parsed.inReplyTo);

	if (!isFromBlogger || !hasReplySignal) {
		return;
	}

	const textBody =
		typeof parsed.text === 'string' && parsed.text.trim()
			? parsed.text
			: typeof parsed.html === 'string'
				? parsed.html
						.replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
						.replace(/<br\s*\/?>/gi, '\n')
						.replace(/<\/(?:p|div)>/gi, '\n')
						.replace(/<[^>]+>/g, '')
				: '';
	const htmlBody = typeof parsed.html === 'string' ? parsed.html : '';
	const commentId = extractCommentId(textBody, htmlBody, SITE_HOST);

	if (!commentId) {
		return;
	}

	const replyText = stripQuotedReply(textBody);
	if (!replyText) {
		console.log(`[mail-reply] Skip uid=${uid} (empty reply text after quote strip)`);
		processedIdSet.add(msgId);
		saveState();
		return;
	}

	console.log(`[mail-reply] Matched reply uid=${uid} -> commentId=${commentId} (${replyText.slice(0, 60)})`);

	const parent = await findParentCommentById(commentId);
	if (!parent) {
		console.warn(`[mail-reply] Parent comment ${commentId} not found in Twikoo, skipping uid=${uid}`);
		processedIdSet.add(msgId);
		saveState();
		return;
	}

	const submitRes = await submitReplyToTwikoo(parent, replyText);
	processedIdSet.add(msgId);
	saveState();
	console.log(
		`[mail-reply] Posted reply id=${submitRes.id} to ${parent.url} (pid=${commentId}, notified=${parent.mail || 'none'})`
	);

	// Remove the self-sent reply copy from INBOX so the blogger's inbox stays clean
	if (DELETE_PROCESSED_REPLY) {
		try {
			await client.messageDelete(uid, { uid: true });
			console.log(`[mail-reply] Cleaned self-reply uid=${uid} from INBOX`);
		} catch (err) {
			console.warn(`[mail-reply] Could not delete uid=${uid} from INBOX:`, err.message);
		}
	}
}

let checking = false;

async function syncNewMessages(client) {
	if (checking) return;
	checking = true;
	try {
		const lock = await client.getMailboxLock('INBOX');
		try {
			// Force IMAP server (especially QQ Mail) to flush new EXISTS/UIDNEXT state
			await client.noop();
			const uidNext = Number(client.mailbox?.uidNext || 1);
			// First boot: record current watermark so we never replay old mailbox history
			if (state.lastUid === 0) {
				state.lastUid = Math.max(0, uidNext - 1);
				saveState();
				console.log(`[mail-reply] Initialized INBOX watermark at UID ${state.lastUid}`);
				return;
			}

			// Query live UIDs directly rather than trusting cached uidNext
			const range = `${state.lastUid + 1}:*`;
			const foundUids = await client.search({ uid: range }, { uid: true });
			const newUids = (Array.isArray(foundUids) ? foundUids : [])
				.filter((u) => u > state.lastUid)
				.sort((a, b) => a - b);

			if (newUids.length === 0) {
				return;
			}

			for await (const msg of client.fetch(newUids, { uid: true, source: true }, { uid: true })) {
				if (msg.uid <= state.lastUid) continue;
				try {
					await handleEmail(client, msg.uid, msg.source);
				} catch (err) {
					console.error(`[mail-reply] Error handling uid=${msg.uid}:`, err.message);
				}
				if (msg.uid > state.lastUid) {
					state.lastUid = msg.uid;
					saveState();
				}
			}
		} finally {
			lock.release();
		}
	} finally {
		checking = false;
	}
}

async function runLoop() {
	while (true) {
		const client = new ImapFlow({
			host: IMAP_HOST,
			port: IMAP_PORT,
			secure: true,
			auth: {
				user: IMAP_USER,
				pass: IMAP_PASS,
			},
			logger: false,
		});

		let pollTimer = null;
		try {
			await client.connect();
			console.log(`[mail-reply] Connected to ${IMAP_HOST}:${IMAP_PORT} as ${IMAP_USER}`);

			// Verify Twikoo admin credentials on boot (non-fatal warning if admin password not registered yet)
			try {
				await resolveAdminToken();
				console.log('[mail-reply] Twikoo admin authentication OK');
			} catch (err) {
				console.warn('[mail-reply] Twikoo admin auth pending:', err.message);
			}

			await syncNewMessages(client);

			client.on('exists', () => {
				syncNewMessages(client).catch((err) => console.error('[mail-reply] exists sync error:', err.message));
			});

			pollTimer = setInterval(() => {
				syncNewMessages(client).catch((err) => console.error('[mail-reply] poll sync error:', err.message));
			}, POLL_INTERVAL_MS);

			await new Promise((resolve) => {
				client.once('close', resolve);
				client.once('error', (err) => {
					console.error('[mail-reply] IMAP error:', err.message);
					resolve();
				});
			});
		} catch (err) {
			console.error('[mail-reply] Connection failed:', err.message);
		} finally {
			if (pollTimer) clearInterval(pollTimer);
			try {
				await client.logout();
			} catch {}
		}

		console.log('[mail-reply] Reconnecting in 10s...');
		await new Promise((r) => setTimeout(r, 10_000));
	}
}

process.on('SIGINT', () => {
	saveState();
	process.exit(0);
});
process.on('SIGTERM', () => {
	saveState();
	process.exit(0);
});

runLoop();
