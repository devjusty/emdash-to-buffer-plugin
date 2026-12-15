import { describe, expect, it, vi } from "vitest";

import {
	discoverChannelIds,
	discoverChannels,
	isRetryableBufferStatus,
	sendBufferUpdate,
} from "../src/buffer.js";

describe("sendBufferUpdate", () => {
	it.each(["network", "server"])(
		"does not retry an ambiguous %s failure",
		async (failure) => {
			const fetcher = vi.fn(async () => {
				if (failure === "network") throw new Error("response lost");
				return new Response("unavailable", { status: 503 });
			});
			const result = await sendBufferUpdate({
				fetcher,
				accessToken: "token",
				channelId: "one",
				text: "test",
				baseDelayMs: 0,
				log: { warn: () => {} },
			});
			expect(fetcher).toHaveBeenCalledTimes(1);
			expect(result).toMatchObject({ ok: false, outcome: "unknown" });
		},
	);
});

describe("isRetryableBufferStatus", () => {
	it("retries for 429 and 5xx", () => {
		expect(isRetryableBufferStatus(429)).toBe(true);
		expect(isRetryableBufferStatus(500)).toBe(true);
		expect(isRetryableBufferStatus(503)).toBe(true);
	});

	it("does not retry for non-429 4xx", () => {
		expect(isRetryableBufferStatus(400)).toBe(false);
		expect(isRetryableBufferStatus(401)).toBe(false);
		expect(isRetryableBufferStatus(422)).toBe(false);
	});
});

describe("discoverChannelIds", () => {
	it("discovers channels from organizations", async () => {
		const fetchMock = async (_input: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as {
				query?: string;
				variables?: Record<string, string>;
			};

			if (body.query?.includes("GetOrganizations")) {
				return new Response(
					JSON.stringify({
						data: {
							account: {
								organizations: [{ id: "org-1" }],
							},
						},
					}),
					{ status: 200 },
				);
			}

			if (
				body.query?.includes("GetChannels") &&
				body.variables?.organizationId === "org-1"
			) {
				return new Response(
					JSON.stringify({
						data: {
							channels: [
								{
									id: "chan-1",
									name: "Main X",
									service: "twitter",
									displayName: "main",
								},
								{ id: "chan-2", name: "LinkedIn", service: "linkedin" },
							],
						},
					}),
					{ status: 200 },
				);
			}

			return new Response(JSON.stringify({ data: {} }), { status: 200 });
		};

		const channels = await discoverChannelIds({
			fetcher: fetchMock,
			accessToken: "token",
		});

		expect(channels).toEqual(["chan-1", "chan-2"]);
	});
});

describe("discoverChannels", () => {
	it("returns channel metadata for settings UI", async () => {
		const fetchMock = async (_input: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as {
				query?: string;
				variables?: Record<string, string>;
			};

			if (body.query?.includes("GetOrganizations")) {
				return new Response(
					JSON.stringify({
						data: {
							account: {
								organizations: [{ id: "org-1" }],
							},
						},
					}),
					{ status: 200 },
				);
			}

			return new Response(
				JSON.stringify({
					data: {
						channels: [
							{
								id: "chan-1",
								name: "Main X",
								service: "twitter",
								displayName: "main",
							},
						],
					},
				}),
				{ status: 200 },
			);
		};

		const channels = await discoverChannels({
			fetcher: fetchMock,
			accessToken: "token",
		});
		expect(channels).toEqual([
			{ id: "chan-1", name: "Main X", service: "twitter", username: "main" },
		]);
	});

	it("throws a helpful error when channels query fails", async () => {
		const fetchMock = async (_input: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { query?: string };

			if (body.query?.includes("GetOrganizations")) {
				return new Response(
					JSON.stringify({
						data: {
							account: {
								organizations: [{ id: "org-1" }],
							},
						},
					}),
					{ status: 200 },
				);
			}

			return new Response(
				JSON.stringify({ errors: [{ message: "Forbidden" }] }),
				{ status: 200 },
			);
		};

		await expect(
			discoverChannels({ fetcher: fetchMock, accessToken: "token" }),
		).rejects.toThrow("Buffer channels query failed");
	});
});
