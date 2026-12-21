import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function loadEnvFile(envPath = path.join(__dirname, '.env')) {
	if (!fs.existsSync(envPath)) return;
	const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		const eq = line.indexOf('=');
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		let val = line.slice(eq + 1).trim();
		if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
			val = val.slice(1, -1);
		}
		if (key && !(key in process.env)) {
			process.env[key] = val;
		}
	}
}

export function extractCommentId(text = '', html = '', siteHost = 'junsen.online') {
	const escapedHost = siteHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	// Prefer URLs explicitly pointing to our blog domain with #32-hex Twikoo comment ID
	const domainRe = new RegExp(`${escapedHost}[^\\s"'<>#]*#([a-f0-9]{32})`, 'i');
	const genericTagRe = /\[twikoo-id:([a-f0-9]{32})\]/i;
	const fallbackHashRe = /#([a-f0-9]{32})\b/i;

	for (const source of [html, text]) {
		if (!source) continue;
		const m1 = source.match(domainRe);
		if (m1) return m1[1].toLowerCase();
		const m2 = source.match(genericTagRe);
		if (m2) return m2[1].toLowerCase();
	}
	for (const source of [html, text]) {
		if (!source) continue;
		const m3 = source.match(fallbackHashRe);
		if (m3) return m3[1].toLowerCase();
	}
	return null;
}

const QUOTE_CUT_PATTERNS = [
	/^\s*-{3,}\s*原始邮件\s*-{3,}/i,
	/^\s*原始邮件\s*$/i,
	/^\s*-{3,}\s*Original Message\s*-{3,}/i,
	/^\s*Original Message\s*$/i,
	/^\s*在\s*\d{4}[-/年].*(?:写道|说)[:：]\s*$/,
	/^\s*On\s+.+wrote:\s*$/i,
	/^\s*发件人[:：]\s*/,
	/^\s*From:\s+/i,
	/^\s*_{5,}\s*$/,
	/^\s*--\s*$/,
	/^\s*发送自我的\s*(?:iPhone|iPad|Mac|华为|小米|Android)/i,
	/^\s*Sent from my\s+/i,
];

export function stripQuotedReply(rawText = '') {
	const normalized = String(rawText).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
	const lines = normalized.split('\n');
	const kept = [];

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (QUOTE_CUT_PATTERNS.some((re) => re.test(line))) {
			break;
		}
		// Stop if we hit a block of ">" quoted lines after already collecting reply text
		if (/^\s*>/.test(line) && kept.some((l) => l.trim().length > 0)) {
			break;
		}
		kept.push(line);
	}

	// Trim trailing empty lines and pure quote lines
	while (kept.length > 0 && (!kept[kept.length - 1].trim() || /^\s*>/.test(kept[kept.length - 1]))) {
		kept.pop();
	}
	// Trim leading empty lines
	while (kept.length > 0 && !kept[0].trim()) {
		kept.shift();
	}

	return kept.join('\n').trim();
}

export function isReplySubject(subject = '') {
	return /^\s*(?:re|回复)\s*[:：]/i.test(String(subject));
}

export function plainTextToHtml(text) {
	const escaped = text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
	return escaped
		.split(/\n{2,}/)
		.map((para) => `<p>${para.replace(/\n/g, '<br>')}</p>`)
		.join('\n');
}

export function md5(str) {
	return crypto.createHash('md5').update(String(str)).digest('hex');
}
