#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const CONFIG_FILE = process.argv[2] || path.join(__dirname, 'config.env');
const TWIKOO_DATA = path.join(__dirname, 'twikoo', 'data');
const MAIL_REPLY_ENV = path.join(__dirname, 'mail-reply', '.env');
const PM2_BIN = fs.existsSync('/usr/local/bin/pm2') ? '/usr/local/bin/pm2' : 'pm2';
const NODE_BIN = process.execPath;

function md5(str) {
	return crypto.createHash('md5').update(String(str)).digest('hex');
}

function parseEnv(filePath) {
	if (!fs.existsSync(filePath)) {
		throw new Error(`配置文件不存在：${filePath}\n请先执行：cp ${__dirname}/config.env.example ${filePath}`);
	}
	const result = {};
	for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) continue;
		const eq = line.indexOf('=');
		if (eq === -1) continue;
		const key = line.slice(0, eq).trim();
		let val = line.slice(eq + 1).trim();
		if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
			val = val.slice(1, -1);
		}
		result[key] = val;
	}
	return result;
}

function run(cmd) {
	return execSync(cmd, { stdio: 'inherit' });
}

async function main() {
	const cfg = parseEnv(CONFIG_FILE);
	const rawPass = (cfg.TWIKOO_ADMIN_PASSWORD || '').trim();
	const mailPass = (cfg.QQ_MAIL_AUTH_CODE || cfg.SMTP_PASS || '').trim();

	if (!rawPass) {
		throw new Error('请在 config.env 中填写 TWIKOO_ADMIN_PASSWORD');
	}
	if (!mailPass) {
		throw new Error('请在 config.env 中填写 QQ_MAIL_AUTH_CODE（QQ 邮箱 16 位授权码）');
	}

	const siteName = cfg.SITE_NAME || 'Junsen Blog';
	const siteUrl = (cfg.SITE_URL || 'https://junsen.online').replace(/\/+$/, '');
	const siteHost = cfg.SITE_HOST || new URL(siteUrl).host;
	const bloggerEmail = cfg.BLOGGER_EMAIL || '951434130@qq.com';
	const bloggerNick = cfg.BLOGGER_NICK || 'junsen';
	const bloggerLink = cfg.BLOGGER_LINK || `${siteUrl}/`;
	const smtpService = cfg.SMTP_SERVICE || 'QQ';
	const smtpUser = cfg.SMTP_USER || bloggerEmail;
	const senderName = cfg.SENDER_NAME || siteName;
	const senderEmail = cfg.SENDER_EMAIL || smtpUser;
	const imapHost = cfg.IMAP_HOST || 'imap.qq.com';
	const imapPort = cfg.IMAP_PORT || '993';
	const imapUser = cfg.IMAP_USER || smtpUser;
	const pollMs = cfg.POLL_INTERVAL_MS || '30000';

	// Twikoo Web 前端会先 md5(rawPassword)，后端再存 md5(accessToken)
	const accessToken = md5(rawPass);
	const storedAdminPass = md5(accessToken);

	console.log('=== [1/4] 停止 Twikoo 并写入配置到 LokiJS ===');
	try {
		execSync(`${PM2_BIN} stop blog-twikoo`, { stdio: 'ignore' });
	} catch {}

	const { LokiDatabase } = require(path.join(__dirname, 'twikoo', 'node_modules', '@twikoojs', 'common'));
	const db = new LokiDatabase({ dataDir: TWIKOO_DATA });
	await db.init();
	await db.saveConfig({
		ADMIN_PASS: storedAdminPass,
		SITE_NAME: siteName,
		SITE_URL: siteUrl,
		BLOGGER_EMAIL: bloggerEmail,
		SMTP_SERVICE: smtpService,
		SMTP_USER: smtpUser,
		SMTP_PASS: mailPass,
		SENDER_NAME: senderName,
		SENDER_EMAIL: senderEmail,
		SHOW_REGION: cfg.SHOW_REGION || 'true',
		EMOTION_CDN: cfg.EMOTION_CDN || `${siteUrl}/vendor/owo.json`,
	});
	await db.close();
	console.log('Twikoo 配置与管理员密码已写入完成（同时兼容网页后台直接用明文密码登录）。');

	console.log('=== [2/4] 生成 mail-reply/.env ===');
	const mailEnvContent = [
		`IMAP_HOST=${imapHost}`,
		`IMAP_PORT=${imapPort}`,
		`IMAP_USER=${imapUser}`,
		`IMAP_PASS=${mailPass}`,
		`BLOGGER_EMAIL=${bloggerEmail}`,
		`BLOGGER_NICK=${bloggerNick}`,
		`BLOGGER_LINK=${bloggerLink}`,
		`SITE_HOST=${siteHost}`,
		`TWIKOO_URL=http://127.0.0.1:8080/`,
		`TWIKOO_ADMIN_PASSWORD=${rawPass}`,
		`POLL_INTERVAL_MS=${pollMs}`,
		'',
	].join('\n');
	fs.writeFileSync(MAIL_REPLY_ENV, mailEnvContent, { mode: 0o600 });
	fs.chmodSync(MAIL_REPLY_ENV, 0o600);
	console.log(`已写入 ${MAIL_REPLY_ENV} (权限 600)`);

	console.log('=== [3/4] 启动 / 重启 Twikoo 与邮件直回服务 ===');
	run(`${PM2_BIN} start blog-twikoo`);
	try {
		execSync(`${PM2_BIN} delete blog-mail-reply`, { stdio: 'ignore' });
	} catch {}
	run(
		`${PM2_BIN} start ${path.join(__dirname, 'mail-reply', 'index.mjs')} --name blog-mail-reply --interpreter ${NODE_BIN} --max-memory-restart 128M`
	);
	run(`${PM2_BIN} save`);

	console.log('=== [4/4] 发送测试邮件校验 SMTP 通路 ===');
	await new Promise((r) => setTimeout(r, 2500));
	try {
		const res = await fetch('http://127.0.0.1:8080/', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				event: 'EMAIL_TEST',
				accessToken,
				mail: bloggerEmail,
			}),
		});
		const data = await res.json();
		console.log('EMAIL_TEST 响应:', JSON.stringify(data));
	} catch (err) {
		console.error('EMAIL_TEST 调用失败:', err.message);
	}

	console.log('\n完成！查看邮件直回服务日志：sudo pm2 logs blog-mail-reply --lines 20');
}

main().catch((err) => {
	console.error('[apply-config] 失败:', err.message);
	process.exit(1);
});
