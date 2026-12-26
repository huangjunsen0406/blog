import { getCollection, type CollectionEntry } from 'astro:content';

const UNIT_MS: Record<string, number> = {
	s: 1000,
	m: 60 * 1000,
	h: 60 * 60 * 1000,
	d: 24 * 60 * 60 * 1000,
	w: 7 * 24 * 60 * 60 * 1000,
};

/**
 * 解析日期字符串；若未携带时区信息，统一按北京时间 (+08:00) 解析，
 * 避免本地 macOS 与 GitHub Actions (UTC) 构建结果出现 8 小时偏差。
 */
export function parseBeijingDate(input: Date | string | undefined | null): Date | null {
	if (input == null) return null;
	if (input instanceof Date) {
		return Number.isNaN(input.valueOf()) ? null : input;
	}
	const raw = String(input).trim();
	if (!raw) return null;

	// 已包含显式时区（Z / +08:00 / -0500 等）
	if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
		const d = new Date(raw);
		return Number.isNaN(d.valueOf()) ? null : d;
	}

	// 兼容 YYYY-M-D 或 YYYY-MM-DD [HH:mm[:ss]]
	const m = raw.match(
		/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/
	);
	if (m) {
		const year = m[1];
		const month = m[2].padStart(2, '0');
		const day = m[3].padStart(2, '0');
		const hour = (m[4] ?? '00').padStart(2, '0');
		const minute = (m[5] ?? '00').padStart(2, '0');
		const second = (m[6] ?? '00').padStart(2, '0');
		const d = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}+08:00`);
		return Number.isNaN(d.valueOf()) ? null : d;
	}

	const fallback = new Date(raw);
	return Number.isNaN(fallback.valueOf()) ? null : fallback;
}

/**
 * 解析延迟时长：
 * - 数字：按「天」计算（如 7 表示 7 天）
 * - 字符串：支持 '30m'、'12h'、'7d'、'2w'、'1d12h'，纯数字字符串也按天算
 */
export function parseDelayMs(delay: string | number | undefined | null): number | null {
	if (delay == null) return null;
	if (typeof delay === 'number') {
		return Number.isFinite(delay) && delay >= 0 ? delay * UNIT_MS.d : null;
	}

	const raw = String(delay).trim();
	if (!raw) return null;

	if (/^\d+(?:\.\d+)?$/.test(raw)) {
		return Number(raw) * UNIT_MS.d;
	}

	const tokenRe = /(\d+(?:\.\d+)?)\s*(w|d|h|m|s)/gi;
	let total = 0;
	let matchedLen = 0;
	let match: RegExpExecArray | null;
	while ((match = tokenRe.exec(raw)) !== null) {
		const value = Number(match[1]);
		const unit = match[2].toLowerCase();
		total += value * UNIT_MS[unit];
		matchedLen += match[0].length;
	}

	const compactLen = raw.replace(/\s+/g, '').length;
	if (matchedLen === 0 || matchedLen < compactLen) {
		return null;
	}
	return total;
}

/**
 * 计算文章的实际可见时间（若未配置延迟/定时公开，返回 null）。
 * 同时配置 visibleAfter 和 visibleAfterDelay 时取较晚的那个时间。
 */
export function getPostVisibleAt(post: CollectionEntry<'blog'>): Date | null {
	const candidates: number[] = [];

	const explicitDate = parseBeijingDate(post.data.visibleAfter);
	if (explicitDate) {
		candidates.push(explicitDate.valueOf());
	}

	const delayMs = parseDelayMs(post.data.visibleAfterDelay);
	if (delayMs !== null) {
		const baseDate = parseBeijingDate(post.data.pubDate);
		if (baseDate) {
			candidates.push(baseDate.valueOf() + delayMs);
		}
	}

	if (candidates.length === 0) return null;
	return new Date(Math.max(...candidates));
}

/**
 * 判断文章当前是否对外可见。
 * - 默认：hidden / draft 为 true 时隐藏；未到 visibleAfter / pubDate + visibleAfterDelay 时隐藏。
 * - 本地临时预览隐藏文章：PREVIEW_HIDDEN=1 pnpm dev
 */
export function isPostVisible(post: CollectionEntry<'blog'>, now = new Date()): boolean {
	if (process.env.PREVIEW_HIDDEN === '1' || import.meta.env?.PREVIEW_HIDDEN === 'true') {
		return true;
	}
	if (post.data.hidden || post.data.draft) {
		return false;
	}
	const visibleAt = getPostVisibleAt(post);
	if (visibleAt && now.valueOf() < visibleAt.valueOf()) {
		return false;
	}
	return true;
}

/**
 * 获取所有当前对外可见的博客文章，按 pubDate 倒序排列。
 */
export async function getVisibleBlogPosts(now = new Date()): Promise<CollectionEntry<'blog'>[]> {
	const posts = await getCollection('blog', (post) => isPostVisible(post, now));
	return posts.sort((a, b) => b.data.pubDate.valueOf() - a.data.pubDate.valueOf());
}
