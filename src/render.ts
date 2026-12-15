import type { BufferTemplateData } from "./types.js";

const tagPattern = /\{([a-zA-Z0-9_]+)\}/g;
export const DEFAULT_MESSAGE_TEMPLATE = "{title}: {excerpt}\n{url}";

export function renderMessageTemplate(
	template: string,
	data: BufferTemplateData,
): string {
	const effectiveTemplate =
		template === DEFAULT_MESSAGE_TEMPLATE && !data.excerpt.trim()
			? "{title}\n{url}"
			: template;
	const rendered = effectiveTemplate.replaceAll(
		tagPattern,
		(_full, rawTag: string) => {
			const tag = rawTag.toLowerCase();
			if (tag === "title") return data.title;
			if (tag === "url") return data.url;
			if (tag === "excerpt") return data.excerpt;
			return "";
		},
	);

	return rendered.replaceAll(/\s+/g, " ").trim();
}
