import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

function coerceBeijingDate(val: unknown) {
	if (val instanceof Date || typeof val !== 'string') return val;
	const raw = val.trim();
	if (!raw || /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return raw;
	const m = raw.match(
		/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/
	);
	if (!m) return raw;
	const year = m[1];
	const month = m[2].padStart(2, '0');
	const day = m[3].padStart(2, '0');
	const hour = (m[4] ?? '00').padStart(2, '0');
	const minute = (m[5] ?? '00').padStart(2, '0');
	const second = (m[6] ?? '00').padStart(2, '0');
	return `${year}-${month}-${day}T${hour}:${minute}:${second}+08:00`;
}

const beijingDateSchema = z.preprocess(coerceBeijingDate, z.coerce.date());

const blog = defineCollection({
	// Load Markdown and MDX files in the `src/content/blog/` directory.
	loader: glob({ base: './src/content/blog', pattern: '**/*.{md,mdx}' }),
	// Type-check frontmatter using a schema
	schema: ({ image }) =>
		z.object({
			title: z.string(),
			description: z.string(),
			// Transform string to Date object (naive strings default to Asia/Shanghai UTC+8)
			pubDate: beijingDateSchema,
			updatedDate: beijingDateSchema.optional(),
			heroImage: image().optional(),
			tags: z.array(z.string()).optional(),
			categories: z.array(z.string()).optional(),
			// 控制文章隐藏：设为 true 后不生成页面，也不出现在列表/归档/搜索/RSS/Sitemap
			hidden: z.boolean().optional().default(false),
			draft: z.boolean().optional().default(false),
			// 定时公开：到达指定时间后才对外可见（默认按北京时间 UTC+8 解析）
			visibleAfter: beijingDateSchema.optional(),
			// 延迟公开：在 pubDate 之后延迟多久才对外可见，支持 '30m'/'12h'/'7d'/'2w'/'1d12h' 或数字（天）
			visibleAfterDelay: z.union([z.string(), z.number()]).optional(),
		}),
});

export const collections = { blog };
