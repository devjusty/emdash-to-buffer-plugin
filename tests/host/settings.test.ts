import { createPluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { expect, it, vi } from "vitest";

it("preserves a legacy token when encryption is unavailable", async () => {
	vi.stubEnv("EMDASH_ENCRYPTION_KEY", "");
	let host: Awaited<ReturnType<typeof createPluginRuntimeTestHost>> | undefined;
	try {
		host = await createPluginRuntimeTestHost();
		await host.fixtures.plugin.setting("accessToken", "legacy-token");
		await host.fixtures.plugin.kv("state:discoveredChannels", [
			{ id: "channel-1", name: "Example", service: "linkedin" },
		]);
		const result = await host.admin.submit("/settings", "save_settings", {
			accessToken: "replacement-token",
			messageTemplate: "{title}",
			enabled: true,
		});
		expect(result.toast?.type).toBe("error");
		expect(result.toast?.message).toBe(
			"Could not save the token. Check the server logs and try again.",
		);
		expect(await host.inspect.settings.raw("accessToken")).toBe("legacy-token");
	} finally {
		try {
			await host?.dispose();
		} finally {
			vi.unstubAllEnvs();
		}
	}
});

it("encrypts a replacement token and keeps it readable through the settings page", async () => {
	vi.stubEnv(
		"EMDASH_ENCRYPTION_KEY",
		"emdash_enc_v1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
	);
	let host: Awaited<ReturnType<typeof createPluginRuntimeTestHost>> | undefined;
	try {
		host = await createPluginRuntimeTestHost();
		await host.fixtures.plugin.setting("accessToken", "legacy-token");
		await host.fixtures.plugin.kv("state:discoveredChannels", [
			{ id: "channel-1", name: "Example", service: "linkedin" },
		]);
		const result = await host.admin.submit("/settings", "save_settings", {
			accessToken: "replacement-token",
			messageTemplate: "{title}",
			enabled: true,
		});
		expect(result.toast?.type).toBe("success");
		const raw = await host.inspect.settings.raw("accessToken");
		expect(raw).toMatchObject({ v: 1, kid: expect.any(String) });
		expect(JSON.stringify(raw)).not.toContain("replacement-token");
		const page = await host.admin.loadPage("/settings");
		expect(JSON.stringify(page)).toContain("Configured");
		expect(JSON.stringify(page)).not.toContain("replacement-token");
	} finally {
		try {
			await host?.dispose();
		} finally {
			vi.unstubAllEnvs();
		}
	}
});

it("clears display history without deleting channel or legacy claims", async () => {
	const host = await createPluginRuntimeTestHost();
	try {
		const claim = {
			postId: "post",
			channelId: "one",
			revision: "1",
			attemptId: "attempt",
			state: "queued",
			timestamp: "2026-01-01T00:00:00.000Z",
		};
		await host.fixtures.plugin.kv("state:channel:post:one", claim);
		await host.fixtures.plugin.kv("state:delivered:post", { claimed: true });
		await host.fixtures.plugin.storage("delivery_logs", "log", {
			createdAt: "2026-01-01T00:00:00.000Z",
			status: "success",
			postId: "post",
			postSlug: "example",
			channelId: "one",
			message: "Queued in Buffer",
		});
		await host.admin.act("/settings", "clear_delivery_logs");
		expect(await host.inspect.storage.list("delivery_logs")).toHaveLength(0);
		expect(await host.inspect.kv.get("state:channel:post:one")).toEqual(claim);
		expect(await host.inspect.kv.get("state:delivered:post")).toEqual({
			claimed: true,
		});
	} finally {
		await host.dispose();
	}
});
