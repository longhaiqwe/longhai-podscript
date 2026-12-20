export interface TranslateHttpResponse {
	status: number;
	text: string;
	json?: unknown;
}

export type TranslateRequester = (url: string) => Promise<TranslateHttpResponse>;

export interface SplitFrontmatterResult {
	frontmatter: string;
	body: string;
}

export interface TranslationProgress {
	current: number;
	total: number;
}

const MAX_CHUNK_CHARS = 1200;
const TRANSLATED_HEADING = "## 中文翻译";
const ORIGINAL_HEADING = "## 英文原文";

/**
 * 拆分 Markdown YAML frontmatter 与正文。
 * 若没有合法的 frontmatter，frontmatter 为空字符串，body 为原文。
 */
export function splitFrontmatter(markdown: string): SplitFrontmatterResult {
	const match = markdown.match(/^(---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$))([\s\S]*)$/);
	if (!match) {
		return { frontmatter: "", body: markdown };
	}
	return {
		frontmatter: match[1],
		body: match[2],
	};
}

/** 判断正文是否已包含插件生成的中文翻译章节，避免重复翻译。 */
export function hasTranslationSection(body: string): boolean {
	return body.includes(TRANSLATED_HEADING) && body.includes(ORIGINAL_HEADING);
}

/**
 * 判断文本是否主要为英文：
 * - 忽略 URL、Markdown 符号、数字与空白
 * - 要求至少有一定数量的英文字母（避免极短噪声误判）
 * - 英文字母数量需显著高于中文字符数量
 */
export function isEnglishText(text: string): boolean {
	const cleaned = text
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`[^`]*`/g, " ");
	const latinMatches = cleaned.match(/[A-Za-z]/g) ?? [];
	const cjkMatches = cleaned.match(/[\u4e00-\u9fff]/g) ?? [];
	const latinCount = latinMatches.length;
	const cjkCount = cjkMatches.length;

	if (latinCount < 20) return false;
	const total = latinCount + cjkCount;
	return latinCount / total >= 0.7 && cjkCount / total <= 0.15;
}

/** 将超长单段按句子或空格切分，保证每块不超过 maxChars。 */
function splitLongSegment(segment: string, maxChars: number): string[] {
	if (segment.length <= maxChars) return [segment];
	const parts: string[] = [];
	const sentences = segment.match(/[^.!?;\n]+[.!?;\n]*|[^.!?;\n]+$/g) ?? [segment];
	let buf = "";

	for (const sentence of sentences) {
		if (buf.length + sentence.length <= maxChars) {
			buf += sentence;
			continue;
		}
		if (buf.trim()) {
			parts.push(buf.trim());
			buf = "";
		}
		if (sentence.length <= maxChars) {
			buf = sentence;
		} else {
			// 极端长句无标点：按空格硬切
			let remaining = sentence;
			while (remaining.length > maxChars) {
				let cut = remaining.lastIndexOf(" ", maxChars);
				if (cut <= 0) cut = maxChars;
				parts.push(remaining.slice(0, cut).trim());
				remaining = remaining.slice(cut).trimStart();
			}
			buf = remaining;
		}
	}
	if (buf.trim()) parts.push(buf.trim());
	return parts;
}

/** 按段落将文本切分为适合免费翻译接口请求的分块，尽量保持段落完整性。 */
export function chunkTextForTranslation(text: string, maxChars = MAX_CHUNK_CHARS): string[] {
	const trimmed = text.trim();
	if (!trimmed) return [];

	const paragraphs = trimmed.split(/\r?\n\r?\n+/);
	const chunks: string[] = [];
	let current = "";

	for (const rawPara of paragraphs) {
		const para = rawPara.trim();
		if (!para) continue;

		if (para.length > maxChars) {
			if (current) {
				chunks.push(current);
				current = "";
			}
			chunks.push(...splitLongSegment(para, maxChars));
			continue;
		}

		const candidate = current ? `${current}\n\n${para}` : para;
		if (candidate.length <= maxChars) {
			current = candidate;
		} else {
			if (current) chunks.push(current);
			current = para;
		}
	}

	if (current) chunks.push(current);
	return chunks;
}

/** 解析 Google Translate `translate_a/single` 返回 JSON。 */
export function parseGoogleTranslateResponse(payload: unknown): string {
	if (!Array.isArray(payload) || !Array.isArray(payload[0])) {
		throw new Error("翻译接口返回格式异常。");
	}
	const segments: string[] = [];
	for (const item of payload[0]) {
		if (Array.isArray(item) && typeof item[0] === "string") {
			segments.push(item[0]);
		}
	}
	const result = segments.join("").trim();
	if (!result) {
		throw new Error("翻译接口未返回有效译文。");
	}
	return result;
}

/** 使用免费免配置的 Google Translate 公共接口将英文文本翻译为简体中文。 */
export async function translateEnglishToChinese(
	text: string,
	requester: TranslateRequester,
	onProgress?: (progress: TranslationProgress) => void,
): Promise<string> {
	const chunks = chunkTextForTranslation(text);
	if (chunks.length === 0) {
		throw new Error("正文为空，无法翻译。");
	}

	const translatedChunks: string[] = [];
	for (let i = 0; i < chunks.length; i++) {
		onProgress?.({ current: i + 1, total: chunks.length });
		const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(chunks[i])}`;
		let res: TranslateHttpResponse;
		try {
			res = await requester(url);
		} catch (err) {
			throw new Error(`翻译请求失败，请检查网络或代理设置（第 ${i + 1}/${chunks.length} 段）：${String(err)}`);
		}

		if (res.status === 429) {
			throw new Error("翻译请求过于频繁（429），请稍后再试。");
		}
		if (res.status < 200 || res.status >= 300) {
			throw new Error(`翻译接口返回 HTTP ${res.status}（第 ${i + 1}/${chunks.length} 段）。`);
		}

		let payload: unknown = res.json;
		if (payload === undefined) {
			try {
				payload = JSON.parse(res.text);
			} catch {
				throw new Error(`翻译接口返回了无法解析的数据（第 ${i + 1}/${chunks.length} 段）。`);
			}
		}

		translatedChunks.push(parseGoogleTranslateResponse(payload));
	}

	return translatedChunks.join("\n\n").trim();
}

/** 在 frontmatter 中追加 `translated: "zh-CN"` 标记（若尚未存在）。 */
function addTranslatedFrontmatter(frontmatter: string): string {
	if (!frontmatter) return "";
	if (/^translated\s*:/m.test(frontmatter)) return frontmatter;
	return frontmatter.replace(/\r?\n---(\r?\n|$)/, '\ntranslated: "zh-CN"\n---$1');
}

/**
 * 组装包含「中文翻译」和「英文原文」两个章节的笔记内容，
 * 保留原有 YAML frontmatter 并追加 translated 字段。
 */
export function buildBilingualNoteContent(
	originalMarkdown: string,
	translatedBody: string,
): string {
	const { frontmatter, body } = splitFrontmatter(originalMarkdown);
	const cleanOriginal = body.trim();
	const cleanTranslated = translatedBody.trim();
	const updatedFront = addTranslatedFrontmatter(frontmatter);

	const parts: string[] = [];
	if (updatedFront) {
		parts.push(updatedFront.trimEnd(), "");
	}
	parts.push(TRANSLATED_HEADING, "", cleanTranslated, "", ORIGINAL_HEADING, "", cleanOriginal, "");
	return parts.join("\n");
}
