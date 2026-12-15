import { describe, expect, it } from "vitest";

import { renderMessageTemplate } from "../src/render.js";

describe("renderMessageTemplate", () => {
	it("renders title, url, excerpt, and strips unknown tags", () => {
		const rendered = renderMessageTemplate("{title} {url} {excerpt} {bad}", {
			title: "Hello",
			url: "https://example.com/posts/hello",
			excerpt: "World",
		});

		expect(rendered).toBe("Hello https://example.com/posts/hello World");
	});

	it("omits the default separator when the excerpt is empty", () => {
		expect(
			renderMessageTemplate("{title}: {excerpt}\n{url}", {
				title: "Hello",
				excerpt: "",
				url: "https://example.com/hello",
			}),
		).toBe("Hello https://example.com/hello");
	});
});
