import type { PluginContext } from "emdash/plugin";
import { describe, expect, it } from "vitest";
import {
	claimDelivery,
	finishDelivery,
	readDeliveryStatus,
} from "../src/delivery-state.js";

function context() {
	const values = new Map<string, { value: unknown; revision: string }>();
	let revision = 0;
	const kv = {
		get: async (key: string) => values.get(key)?.value ?? null,
		set: async (key: string, value: unknown) => {
			values.set(key, { value, revision: String(++revision) });
		},
		getVersioned: async (key: string) => values.get(key) ?? null,
		compareAndSet: async (
			key: string,
			expected: string | null,
			value: unknown,
		) => {
			if ((values.get(key)?.revision ?? null) !== expected)
				return { applied: false as const };
			const next = String(++revision);
			values.set(key, { value, revision: next });
			return { applied: true as const, revision: next };
		},
	};
	return { ctx: { kv } as unknown as PluginContext, kv };
}

describe("delivery state", () => {
	it("does not include unsent or definitively failed channels in a confirmed resend", async () => {
		const { ctx } = context();
		expect(
			(await claimDelivery(ctx, "post", "unsent", "rev", "manual-confirmed"))
				.acquired,
		).toBe(false);
		const failed = await claimDelivery(
			ctx,
			"post",
			"failed",
			"rev",
			"automatic",
		);
		if (!failed.acquired) throw new Error("claim not acquired");
		await finishDelivery(ctx, failed, { state: "failed" });
		expect(
			(await claimDelivery(ctx, "post", "failed", "rev", "manual-confirmed"))
				.acquired,
		).toBe(false);
		expect(
			(await claimDelivery(ctx, "post", "failed", "rev", "manual-unsent"))
				.acquired,
		).toBe(true);
	});

	it("allows only one concurrent claim for a channel, but independent channels can proceed", async () => {
		const { ctx } = context();
		const claims = await Promise.all([
			claimDelivery(ctx, "post", "one", "rev", "automatic"),
			claimDelivery(ctx, "post", "one", "rev", "manual-unsent"),
			claimDelivery(ctx, "post", "two", "rev", "automatic"),
		]);
		expect(claims.filter((claim) => claim.acquired)).toHaveLength(2);
	});

	it("does not reclaim an in-flight attempt or let stale completion overwrite state", async () => {
		const { ctx, kv } = context();
		const first = await claimDelivery(
			ctx,
			"post",
			"channel",
			"rev",
			"automatic",
		);
		expect(first.acquired).toBe(true);
		if (!first.acquired) throw new Error("claim not acquired");
		expect(
			(await claimDelivery(ctx, "post", "channel", "rev", "manual-confirmed"))
				.acquired,
		).toBe(false);
		await kv.set(first.key, { ...first.state, state: "unknown" });
		expect(await finishDelivery(ctx, first, { state: "queued" })).toBe(false);
		expect((await readDeliveryStatus(ctx, "post", ["channel"]))[0]?.state).toBe(
			"unknown",
		);
	});

	it("reports legacy post claims as uncertain rather than unsent", async () => {
		const { ctx, kv } = context();
		await kv.set("state:delivered:post", { at: "2026-01-01" });
		expect((await readDeliveryStatus(ctx, "post", ["channel"]))[0]?.state).toBe(
			"unknown",
		);
		expect(
			(await claimDelivery(ctx, "post", "channel", "rev", "manual-unsent"))
				.acquired,
		).toBe(false);
	});

	it("remembers earlier success after a confirmed resend fails", async () => {
		const { ctx } = context();
		const first = await claimDelivery(
			ctx,
			"post",
			"channel",
			"one",
			"automatic",
		);
		if (!first.acquired) throw new Error("claim not acquired");
		await finishDelivery(ctx, first, { state: "queued" });
		const resend = await claimDelivery(
			ctx,
			"post",
			"channel",
			"two",
			"manual-confirmed",
		);
		if (!resend.acquired) throw new Error("resend not acquired");
		await finishDelivery(ctx, resend, { state: "failed" });
		expect(
			(await claimDelivery(ctx, "post", "channel", "two", "manual-unsent"))
				.acquired,
		).toBe(false);
	});

	it.each(["unknown outcome", "legacy claim"])(
		"still requires confirmation after a rejected resend of a channel with an earlier %s",
		async (history) => {
			const { ctx, kv } = context();
			if (history === "legacy claim") {
				await kv.set("state:delivered:post", { at: "2026-01-01" });
			} else {
				const first = await claimDelivery(
					ctx,
					"post",
					"channel",
					"rev",
					"automatic",
				);
				if (!first.acquired) throw new Error("claim not acquired");
				await finishDelivery(ctx, first, { state: "unknown" });
			}

			const resend = await claimDelivery(
				ctx,
				"post",
				"channel",
				"rev",
				"manual-confirmed",
			);
			if (!resend.acquired) throw new Error("resend not acquired");
			await finishDelivery(ctx, resend, { state: "failed" });

			expect(
				(await claimDelivery(ctx, "post", "channel", "rev", "manual-unsent"))
					.acquired,
			).toBe(false);
			expect(
				(await claimDelivery(ctx, "post", "channel", "rev", "manual-confirmed"))
					.acquired,
			).toBe(true);
		},
	);

	it("does not retry a failed republish for the same revision automatically", async () => {
		const { ctx } = context();
		const first = await claimDelivery(
			ctx,
			"post",
			"channel",
			"revision",
			"republish",
		);
		if (!first.acquired) throw new Error("claim not acquired");
		await finishDelivery(ctx, first, { state: "failed" });
		expect(
			(await claimDelivery(ctx, "post", "channel", "revision", "republish"))
				.acquired,
		).toBe(false);
	});
});
