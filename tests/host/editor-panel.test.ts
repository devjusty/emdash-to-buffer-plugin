import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { expect, it } from "vitest";

it("loads the Buffer panel for a saved post", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		await host.fixtures.collection({
			slug: "posts",
			label: "Posts",
			fields: [{ slug: "title", label: "Title", type: "string" }],
		});
		const post = await host.fixtures.content("posts", {
			data: { title: "Saved post" },
		});
		const panel = await host.admin.loadEditorPanel("buffer", "posts", post.id);
		expect(JSON.stringify(panel.blocks)).toContain("Saved post");
		expect(JSON.stringify(panel.blocks)).toContain("Publish this post");
	} finally {
		await host.dispose();
	}
});

it("loads the Buffer panel for a saved post without a title", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		await host.fixtures.collection({ slug: "posts", label: "Posts" });
		const post = await host.fixtures.content("posts", {
			slug: "untitled",
			data: {},
		});
		const panel = await host.admin.loadEditorPanel("buffer", "posts", post.id);
		expect(JSON.stringify(panel.blocks)).toContain("Publish this post");
	} finally {
		await host.dispose();
	}
});

it("sends the saved published post selected by the host, not an input id", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		await host.fixtures.collection({
			slug: "posts",
			label: "Posts",
			fields: [{ slug: "title", label: "Title", type: "string" }],
		});
		const post = await host.fixtures.content("posts", {
			status: "published",
			slug: "saved",
			data: { title: "Saved post" },
		});
		const other = await host.fixtures.content("posts", {
			status: "published",
			slug: "other",
			data: { title: "Other post" },
		});
		await host.fixtures.plugin.setting("accessToken", "test-token");
		await host.fixtures.plugin.setting("enabledChannelIds", ["channel-1"]);
		await host.fixtures.plugin.kv("state:discoveredChannels", [
			{ id: "channel-1", name: "Example", service: "linkedin" },
		]);
		await host.http.respond(
			"https://api.buffer.com/",
			Response.json({ data: { createPost: { post: { id: "buffer-post" } } } }),
		);
		await host.admin.actEditorPanel("buffer", "posts", post.id, "send_unsent", {
			value: other.id,
		});
		const requests = host.http.requests();
		expect(requests).toHaveLength(1);
		const body = new TextDecoder().decode(requests[0]?.body);
		expect(body).toContain("Saved post");
		expect(body).not.toContain("Other post");
		const panel = await host.admin.actEditorPanel(
			"buffer",
			"posts",
			post.id,
			"send_unsent",
		);
		expect(host.http.requests()).toHaveLength(1);
		expect(JSON.stringify(panel.blocks)).toContain("queued");
		expect(JSON.stringify(panel.blocks)).toContain("resend_confirmed");
		expect(JSON.stringify(panel.blocks)).toContain("duplicate");
		await host.http.respond(
			"https://api.buffer.com/",
			Response.json({
				data: { createPost: { post: { id: "buffer-post-2" } } },
			}),
		);
		await host.admin.actEditorPanel(
			"buffer",
			"posts",
			post.id,
			"resend_confirmed",
		);
		expect(host.http.requests()).toHaveLength(2);
	} finally {
		await host.dispose();
	}
});

it("lets an author load their own panel but rejects another author's post", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		await host.fixtures.collection({ slug: "posts", label: "Posts" });
		const author = await host.fixtures.user({
			email: "author@example.test",
			role: "author",
		});
		const another = await host.fixtures.user({
			email: "other@example.test",
			role: "author",
		});
		const post = await host.fixtures.content("posts", {
			data: {},
			authorId: author.id,
		});
		await expect(
			host.admin.loadEditorPanel("buffer", "posts", post.id, { user: author }),
		).resolves.toBeDefined();
		await expect(
			host.admin.loadEditorPanel("buffer", "posts", post.id, { user: another }),
		).rejects.toThrow();
	} finally {
		await host.dispose();
	}
});

it("lets an editor load the Buffer panel for an author's post", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		await host.fixtures.collection({
			slug: "posts",
			label: "Posts",
			fields: [{ slug: "title", label: "Title", type: "string" }],
		});
		const author = await host.fixtures.user({
			email: "author@example.test",
			role: "author",
		});
		const editor = await host.fixtures.user({
			email: "editor@example.test",
			role: "editor",
		});
		const post = await host.fixtures.content("posts", {
			data: { title: "Author's post" },
			authorId: author.id,
		});
		const panel = await host.admin.loadEditorPanel("buffer", "posts", post.id, {
			user: editor,
		});
		expect(JSON.stringify(panel.blocks)).toContain("Author's post");
	} finally {
		await host.dispose();
	}
});

it("shows partial channel results and the saved automatic skip reason", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		await host.fixtures.collection({ slug: "posts", label: "Posts" });
		const post = await host.fixtures.content("posts", {
			status: "published",
			data: {},
		});
		await host.fixtures.plugin.setting("accessToken", "test-token");
		await host.fixtures.plugin.kv("state:discoveredChannels", [
			{ id: "one", name: "One", service: "linkedin" },
			{ id: "two", name: "Two", service: "linkedin" },
		]);
		await host.fixtures.plugin.kv(`state:channel:${post.id}:one`, {
			postId: post.id,
			channelId: "one",
			state: "queued",
			revision: "1",
			attemptId: "one",
			timestamp: "2026-01-01T00:00:00.000Z",
		});
		await host.fixtures.plugin.kv(`state:channel:${post.id}:two`, {
			postId: post.id,
			channelId: "two",
			state: "failed",
			revision: "1",
			attemptId: "two",
			timestamp: "2026-01-01T00:00:00.000Z",
			error: "Buffer rejected the request",
		});
		await host.fixtures.plugin.kv(
			`state:automaticSkip:${post.id}`,
			"First publication could not be confirmed",
		);
		const panel = JSON.stringify(
			await host.admin.loadEditorPanel("buffer", "posts", post.id),
		);
		expect(panel).toContain("Partially queued");
		expect(panel).toContain("Buffer rejected the request");
		expect(panel).toContain("First publication could not be confirmed");
		expect(panel).toContain("2026-01-01");
		expect(panel).toContain("Normal send targets: Two");
		expect(panel).toContain("Confirmed resend targets: One");
	} finally {
		await host.dispose();
	}
});

it("refuses sends for drafts, missing tokens, and an explicitly empty channel list", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		await host.fixtures.collection({ slug: "posts", label: "Posts" });
		const draft = await host.fixtures.content("posts", { data: {} });
		const published = await host.fixtures.content("posts", {
			status: "published",
			data: {},
		});
		const missingToken = await host.admin.actEditorPanel(
			"buffer",
			"posts",
			published.id,
			"send_unsent",
		);
		expect(JSON.stringify(missingToken)).toContain("access token");
		await host.fixtures.plugin.setting("accessToken", "test-token");
		await host.fixtures.plugin.setting("enabledChannelIds", []);
		await host.fixtures.plugin.kv("state:discoveredChannels", [
			{ id: "one", name: "One", service: "linkedin" },
		]);
		const noChannels = await host.admin.actEditorPanel(
			"buffer",
			"posts",
			published.id,
			"send_unsent",
		);
		expect(JSON.stringify(noChannels)).toContain("No enabled Buffer channels");
		const draftPanel = await host.admin.actEditorPanel(
			"buffer",
			"posts",
			draft.id,
			"resend_confirmed",
		);
		expect(JSON.stringify(draftPanel)).toContain("Publish this post");
		expect(host.http.requests()).toHaveLength(0);
	} finally {
		await host.dispose();
	}
});

it("shares an atomic claim between a publish hook and an editor send", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		await host.fixtures.collection({ slug: "posts", label: "Posts" });
		const post = await host.fixtures.content("posts", {
			status: "published",
			data: {},
		});
		await host.fixtures.plugin.setting("accessToken", "test-token");
		await host.fixtures.plugin.kv("state:discoveredChannels", [
			{ id: "one", name: "One", service: "linkedin" },
		]);
		await host.http.respond(
			"https://api.buffer.com/",
			Response.json({ data: { createPost: { post: { id: "buffer-post" } } } }),
		);
		await Promise.all([
			host.transport.invokeHook("content:afterSave", {
				collection: "posts",
				content: post,
				isNew: true,
			}),
			host.admin.actEditorPanel("buffer", "posts", post.id, "send_unsent"),
		]);
		expect(host.http.requests()).toHaveLength(1);
	} finally {
		await host.dispose();
	}
});
