import type {
	ContentHookEvent,
	ContentPublishStateChangeEvent,
	PluginContext,
	SandboxedPlugin,
	SandboxedRouteContext,
} from "emdash/plugin";

import {
	type BufferChannel,
	discoverChannels,
	normalizeMediaUrl,
	type SendBufferUpdateArgs,
	sendBufferUpdate,
} from "./buffer.js";
import {
	type Claim,
	claimDelivery,
	finishDelivery,
	readDeliveryStatus,
} from "./delivery-state.js";
import { inspectBufferImageUrl } from "./images.js";
import { DEFAULT_MESSAGE_TEMPLATE, renderMessageTemplate } from "./render.js";
import type { DeliveryLogRecord } from "./types.js";

type PublishHookName = "content:afterSave" | "content:afterPublish";
export type ChannelResult = {
	channelId: string;
	state: "queued" | "failed" | "unknown" | "skipped";
	reason?: string;
};

// Block Kit requires every table to name the action its sort and "load more"
// controls send (@emdash-cms/blocks validation: table.page_action_id).
const CHANNELS_TABLE_PAGE_ACTION = "channels_table_page";
const DELIVERY_LOGS_TABLE_PAGE_ACTION = "delivery_logs_table_page";

interface AdminInteraction {
	type?: string;
	page?: string;
	action_id?: string;
	values?: Record<string, unknown>;
}

interface DiscoveryErrorState {
	message: string;
	timestamp: string;
}

function getContentData(
	content: Record<string, unknown>,
): Record<string, unknown> {
	const data = content.data;
	if (data && typeof data === "object") return data as Record<string, unknown>;
	return content;
}

function getContentSeo(
	content: Record<string, unknown>,
): Record<string, unknown> | null {
	if (content.seo && typeof content.seo === "object")
		return content.seo as Record<string, unknown>;
	const data = getContentData(content);
	if (data.seo && typeof data.seo === "object")
		return data.seo as Record<string, unknown>;
	return null;
}

function pickTimestamp(
	content: Record<string, unknown>,
	keys: readonly string[],
): string | null {
	const data = getContentData(content);
	const sources = data === content ? [content] : [content, data];
	for (const source of sources) {
		for (const key of keys) {
			const value = source[key];
			if (typeof value === "string" && value.trim().length > 0) return value;
		}
	}
	return null;
}

function getUpdatedAt(content: Record<string, unknown>): string | null {
	return pickTimestamp(content, ["updatedAt", "updated_at"]);
}

async function pruneDeliveryLogs(
	ctx: PluginContext,
	maxItems: number,
): Promise<void> {
	const deliveryLogs = ctx.storage?.delivery_logs;
	if (!deliveryLogs) return;

	const pageSize = 500;
	let totalCount = 0;
	let cursor: string | undefined;
	const pageIds: string[][] = [];

	while (true) {
		const result = await deliveryLogs.query({
			orderBy: { createdAt: "asc" },
			limit: pageSize,
			...(cursor ? { cursor } : {}),
		});

		const ids = (Array.isArray(result?.items) ? result.items : [])
			.map((item) => (item && typeof item.id === "string" ? item.id : ""))
			.filter(Boolean);
		pageIds.push(ids);
		totalCount += ids.length;

		const nextCursor =
			typeof result?.cursor === "string" && result.cursor.length > 0
				? result.cursor
				: undefined;
		const hasMore = result?.hasMore === true || !!nextCursor;
		if (!hasMore) break;
		if (!nextCursor) break;
		cursor = nextCursor;
	}

	let remainingToDelete = totalCount - maxItems;
	if (remainingToDelete <= 0) return;

	for (const ids of pageIds) {
		if (remainingToDelete <= 0) break;
		const batch = ids.slice(0, remainingToDelete);
		if (batch.length > 0) {
			await deliveryLogs.deleteMany(batch);
			remainingToDelete -= batch.length;
		}
	}
}

async function appendDeliveryLog(
	ctx: PluginContext,
	record: DeliveryLogRecord,
): Promise<void> {
	try {
		const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
		await ctx.storage?.delivery_logs?.put(id, record);
		await pruneDeliveryLogs(ctx, 200);
	} catch (error) {
		ctx.log.warn("emdash-to-buffer could not persist delivery log", {
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

function logPublishAttempt(
	ctx: PluginContext,
	hook: PublishHookName,
	collection: string,
	content: Record<string, unknown>,
	metadata: { isNew: boolean; status: string | null },
) {
	ctx.log.info("emdash-to-buffer publish attempt", {
		hook,
		collection,
		contentId: typeof content.id === "string" ? content.id : undefined,
		contentStatus: metadata.status,
		isNew: metadata.isNew,
	});
}

function resolveAbsoluteUrl(path: string, siteUrl: string | null): string {
	if (!siteUrl) return path;
	try {
		return new URL(path, siteUrl).toString();
	} catch {
		return path;
	}
}

function normalizePostSlug(rawSlug: unknown): string {
	const slug = typeof rawSlug === "string" ? rawSlug.trim() : "";
	return slug.replace(/^\/+/, "");
}

function resolvePublishedUrl(
	content: Record<string, unknown>,
	siteUrl: string | null,
): string {
	const seo = getContentSeo(content);
	const canonical =
		seo && typeof seo.canonical === "string" ? seo.canonical.trim() : "";
	if (canonical.length > 0) {
		if (/^https?:\/\//iu.test(canonical)) return canonical;
		const canonicalPath = canonical.startsWith("/")
			? canonical
			: `/${canonical}`;
		return resolveAbsoluteUrl(canonicalPath, siteUrl);
	}

	const slug = normalizePostSlug(content.slug);
	return resolveAbsoluteUrl(`/posts/${slug}`, siteUrl);
}

function isPublished(content: Record<string, unknown>): boolean {
	return content.status === "published";
}

function normalizeEnabledChannelIds(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const ids = value
		.map((item) => (typeof item === "string" ? item.trim() : ""))
		.filter(Boolean);
	return [...new Set(ids)];
}

function getChannelLabel(channel: BufferChannel): string {
	if (channel.username)
		return `${channel.name} (${channel.service}: ${channel.username})`;
	return `${channel.name} (${channel.service})`;
}

async function loadDiscoveredChannels(
	ctx: PluginContext,
): Promise<BufferChannel[]> {
	const value = await ctx.kv.get<unknown>("state:discoveredChannels");
	if (!Array.isArray(value)) return [];

	const channels: BufferChannel[] = [];
	for (const item of value) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		if (typeof row.id !== "string") continue;
		if (typeof row.name !== "string") continue;
		if (typeof row.service !== "string") continue;

		const channel: BufferChannel = {
			id: row.id,
			name: row.name,
			service: row.service,
		};
		if (typeof row.username === "string") {
			channel.username = row.username;
		}
		channels.push(channel);
	}

	return channels;
}

async function loadRecentDeliveryLogs(
	ctx: PluginContext,
): Promise<DeliveryLogRecord[]> {
	try {
		const deliveryLogs = ctx.storage?.delivery_logs;
		if (!deliveryLogs) return [];

		const result = await deliveryLogs.query({
			orderBy: { createdAt: "desc" },
			limit: 50,
		});

		const items = Array.isArray(result?.items) ? result.items : [];
		const records: DeliveryLogRecord[] = [];
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const wrapped = item as Record<string, unknown>;
			if (!wrapped.data || typeof wrapped.data !== "object") continue;
			const row = wrapped.data as Record<string, unknown>;
			if (typeof row.createdAt !== "string") continue;
			if (
				row.status !== "success" &&
				row.status !== "failed" &&
				row.status !== "unknown" &&
				row.status !== "skipped"
			)
				continue;
			if (typeof row.postId !== "string") continue;
			if (typeof row.postSlug !== "string") continue;
			if (typeof row.channelId !== "string") continue;
			if (typeof row.message !== "string") continue;

			records.push({
				createdAt: row.createdAt,
				status: row.status,
				postId: row.postId,
				postSlug: row.postSlug,
				channelId: row.channelId,
				channelService:
					typeof row.channelService === "string"
						? row.channelService
						: undefined,
				code: typeof row.code === "string" ? row.code : undefined,
				message: row.message,
			});
		}

		return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	} catch (error) {
		ctx.log.warn("emdash-to-buffer could not load delivery logs", {
			message: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

async function clearAllDeliveryLogs(ctx: PluginContext): Promise<number> {
	const deliveryLogs = ctx.storage?.delivery_logs;
	if (!deliveryLogs) return 0;

	const pageSize = 500;
	let cursor: string | undefined;
	const allIds: string[] = [];

	while (true) {
		const result = await deliveryLogs.query({
			orderBy: { createdAt: "asc" },
			limit: pageSize,
			...(cursor ? { cursor } : {}),
		});

		const ids = (Array.isArray(result?.items) ? result.items : [])
			.map((item) => (item && typeof item.id === "string" ? item.id : ""))
			.filter(Boolean);

		if (ids.length > 0) {
			allIds.push(...ids);
		}

		const nextCursor =
			typeof result?.cursor === "string" && result.cursor.length > 0
				? result.cursor
				: undefined;
		const hasMore = result?.hasMore === true || !!nextCursor;
		if (!hasMore) break;
		if (!nextCursor) break;
		cursor = nextCursor;
	}

	if (allIds.length === 0) return 0;

	const uniqueIds = [...new Set(allIds)];
	await deliveryLogs.deleteMany(uniqueIds);
	return uniqueIds.length;
}

function parseDiscoveryError(value: unknown): DiscoveryErrorState | null {
	if (!value || typeof value !== "object") return null;
	const row = value as Record<string, unknown>;
	if (typeof row.message !== "string") return null;
	if (typeof row.timestamp !== "string") return null;
	return {
		message: "Buffer channel discovery failed. Check your token and try again.",
		timestamp: row.timestamp,
	};
}

async function discoverAndPersistChannels(
	ctx: PluginContext,
	accessToken: string,
): Promise<BufferChannel[]> {
	if (!ctx.http) return [];
	try {
		const channels = await discoverChannels({
			fetcher: ctx.http.fetch,
			accessToken,
		});
		await ctx.kv.set("state:discoveredChannels", channels);
		await ctx.kv.set("state:discoveredAt", new Date().toISOString());
		await ctx.kv.set("state:lastDiscoveryError", null);
		return channels;
	} catch {
		const message =
			"Buffer channel discovery failed. Check your token and try again.";
		await ctx.kv.set("state:lastDiscoveryError", {
			message,
			timestamp: new Date().toISOString(),
		});
		ctx.log.error("emdash-to-buffer channel discovery failed", { message });
		return [];
	}
}

async function getChannelsForPublishing(
	ctx: PluginContext,
	accessToken: string,
): Promise<BufferChannel[]> {
	const explicit = normalizeEnabledChannelIds(
		await ctx.kv.get<unknown>("settings:enabledChannelIds"),
	);
	const cached = await loadDiscoveredChannels(ctx);
	if (explicit) {
		if (explicit.length === 0) return [];
		if (cached.length === 0) {
			const discovered = await discoverAndPersistChannels(ctx, accessToken);
			const selected = new Set(explicit);
			return discovered.filter((channel) => selected.has(channel.id));
		}
		const selected = new Set(explicit);
		return cached.filter((channel) => selected.has(channel.id));
	}

	if (cached.length > 0) return cached;

	const discovered = await discoverAndPersistChannels(ctx, accessToken);
	return discovered;
}

export async function handleAfterSave(
	event: ContentHookEvent,
	ctx: PluginContext,
): Promise<void> {
	if (event.collection !== "posts") return;
	// Create-as-published only. Draft → live goes through content:afterPublish.
	if (event.isNew !== true || !isPublished(event.content)) return;
	await handlePublishedContent(
		event.collection,
		event.content,
		ctx,
		"content:afterSave",
		{ isNew: true },
	);
}

export async function handleAfterPublish(
	event: ContentPublishStateChangeEvent,
	ctx: PluginContext,
): Promise<void> {
	if (event.collection !== "posts") return;
	if (!isPublished(event.content)) return;
	if ((await ctx.settings.get<boolean>("repostOnRepublish")) !== true) {
		if (typeof event.content.id === "string" && event.content.id) {
			await ctx.kv.set(
				`state:automaticSkip:${event.content.id}`,
				"First publication could not be confirmed",
			);
		}
		await appendDeliveryLog(ctx, {
			createdAt: new Date().toISOString(),
			status: "skipped",
			postId: typeof event.content.id === "string" ? event.content.id : "",
			postSlug:
				typeof event.content.slug === "string" ? event.content.slug : "",
			channelId: "-",
			message:
				"Skipped automatic delivery: first publication cannot be confirmed",
		});
		return;
	}
	await handlePublishedContent(
		event.collection,
		event.content,
		ctx,
		"content:afterPublish",
		{ isNew: false },
	);
}

async function handlePublishedContent(
	collection: string,
	content: Record<string, unknown>,
	ctx: PluginContext,
	hook: PublishHookName,
	metadata: { isNew: boolean; mode?: "manual-unsent" | "manual-confirmed" },
): Promise<ChannelResult[]> {
	if (!isPublished(content))
		return [
			{ channelId: "-", state: "skipped", reason: "post is not published" },
		];

	const postId = typeof content.id === "string" ? content.id : "";
	const postSlug = typeof content.slug === "string" ? content.slug : "";
	logPublishAttempt(ctx, hook, collection, content, {
		isNew: metadata.isNew,
		status: typeof content.status === "string" ? content.status : null,
	});

	const enabled = (await ctx.settings.get<boolean>("enabled")) ?? true;
	if (!enabled) {
		await appendDeliveryLog(ctx, {
			createdAt: new Date().toISOString(),
			status: "failed",
			postId,
			postSlug,
			channelId: "-",
			message: "Buffer posting is disabled in plugin settings",
		});
		return [{ channelId: "-", state: "skipped", reason: "posting disabled" }];
	}

	const accessToken = await ctx.settings.get<string>("accessToken");
	if (!accessToken || !ctx.http) {
		ctx.log.warn("emdash-to-buffer skipped send due to missing settings", {
			hasAccessToken: !!accessToken,
			hasHttp: !!ctx.http,
		});
		await appendDeliveryLog(ctx, {
			createdAt: new Date().toISOString(),
			status: "failed",
			postId,
			postSlug,
			channelId: "-",
			message: !accessToken
				? "Missing Buffer access token in plugin settings"
				: "Plugin HTTP access is unavailable",
		});
		return [
			{
				channelId: "-",
				state: "skipped",
				reason: "missing credentials or HTTP access",
			},
		];
	}

	const channels = await getChannelsForPublishing(ctx, accessToken);
	if (channels.length === 0) {
		ctx.log.warn(
			"emdash-to-buffer skipped send because no Buffer channels are enabled",
		);
		await appendDeliveryLog(ctx, {
			createdAt: new Date().toISOString(),
			status: "failed",
			postId,
			postSlug,
			channelId: "-",
			message: "No enabled Buffer channels found",
		});
		return [
			{ channelId: "-", state: "skipped", reason: "no enabled channels" },
		];
	}

	const payload = await preparePublishPayload(ctx, content, {
		postId,
		postSlug,
		channelCount: channels.length,
	});
	const results: ChannelResult[] = [];
	const revision = getUpdatedAt(content);
	const mode =
		metadata.mode ??
		(hook === "content:afterPublish" ? "republish" : "automatic");
	// Claim each channel before sending so automatic and manual sends cannot
	// queue the same channel concurrently.
	for (const channel of channels) {
		if (!postId || (mode === "republish" && !revision)) {
			results.push({
				channelId: channel.id,
				state: "skipped",
				reason: "missing post identity or revision",
			});
			continue;
		}
		const claim = await claimDelivery(
			ctx,
			postId,
			channel.id,
			revision ?? "",
			mode,
		);
		if (!claim.acquired) {
			results.push({
				channelId: channel.id,
				state: "skipped",
				reason: claim.reason,
			});
			continue;
		}
		results.push(
			await sendClaimedChannel(ctx, claim, channel, {
				...payload,
				fetcher: ctx.http.fetch,
				accessToken,
				postSlug,
			}),
		);
	}
	return results;
}

async function preparePublishPayload(
	ctx: PluginContext,
	content: Record<string, unknown>,
	post: { postId: string; postSlug: string; channelCount: number },
) {
	const messageTemplate =
		(await ctx.settings.get<string>("messageTemplate")) ??
		DEFAULT_MESSAGE_TEMPLATE;
	const siteUrl =
		ctx.site.url || (await ctx.settings.get<string>("siteUrl")) || null;
	const url = resolvePublishedUrl(content, siteUrl);
	const contentData = getContentData(content);
	const imageInspection = inspectBufferImageUrl(content, siteUrl);
	const imageUrl = normalizeMediaUrl(imageInspection.url ?? undefined) ?? null;
	const imageDebug = {
		contentKeys: Object.keys(content),
		dataKeys: contentData !== content ? Object.keys(contentData) : [],
		seoKeys: objectKeys(content.seo) ?? objectKeys(contentData.seo) ?? [],
		pickedImageUrl: imageInspection.url ?? null,
		pickedImageSource: imageInspection.source,
		rawImageUrl: imageInspection.rawUrl,
		postUrl: url,
	};
	ctx.log.info("emdash-to-buffer image extraction", imageDebug);
	const text = renderMessageTemplate(messageTemplate, {
		title: typeof contentData.title === "string" ? contentData.title : "",
		url,
		excerpt: typeof contentData.excerpt === "string" ? contentData.excerpt : "",
	});
	ctx.log.info("emdash-to-buffer publish payload", {
		...post,
		textLength: text.length,
		postUrl: url,
		imageUrl,
		imageSource: imageInspection.source,
	});
	return { url, imageUrl, text };
}

function objectKeys(value: unknown): string[] | undefined {
	if (value && typeof value === "object") return Object.keys(value);
}

async function sendClaimedChannel(
	ctx: PluginContext,
	claim: Claim,
	channel: BufferChannel,
	payload: Awaited<ReturnType<typeof preparePublishPayload>> & {
		accessToken: string;
		fetcher: SendBufferUpdateArgs["fetcher"];
		postSlug: string;
	},
): Promise<ChannelResult> {
	const { postId, channelId } = claim.state;
	const { accessToken, fetcher, postSlug, url, text, imageUrl } = payload;
	const result = await sendBufferUpdate({
		fetcher,
		accessToken,
		channelId,
		channelService: channel.service,
		postUrl: url,
		text,
		mediaUrl: imageUrl ?? undefined,
		log: ctx.log,
	});
	const state = result.ok ? "queued" : (result.outcome ?? "unknown");
	const error = result.ok ? undefined : result.error;
	const recorded = await finishDelivery(ctx, claim, {
		state,
		...(error ? { error } : {}),
	});
	if (!recorded) {
		await appendDeliveryLog(ctx, {
			createdAt: new Date().toISOString(),
			status: "unknown",
			postId,
			postSlug,
			channelId,
			channelService: channel.service,
			message:
				"Delivery outcome could not be recorded; check Buffer before retrying",
		});
		return {
			channelId,
			state: "unknown",
			reason: "delivery result could not be recorded",
		};
	}

	const code =
		typeof result.status === "number" ? String(result.status) : undefined;
	const logFields = {
		postId,
		postSlug,
		channelId,
		channelService: channel.service,
		code,
	};
	if (!result.ok) {
		await ctx.kv.set("state:lastError", {
			timestamp: new Date().toISOString(),
			channelId,
			channelService: channel.service,
			status: result.status ?? null,
			error: result.error ?? "unknown",
		});
		ctx.log.error("emdash-to-buffer send failed", {
			channelId,
			channelService: channel.service,
			status: result.status,
			error: result.error,
		});
		await appendDeliveryLog(ctx, {
			createdAt: new Date().toISOString(),
			...logFields,
			status: state === "failed" ? "failed" : "unknown",
			message: result.error ?? "Unknown error",
		});
		return { channelId, state, reason: result.error };
	}

	ctx.log.info("emdash-to-buffer send succeeded", {
		channelId,
		channelService: channel.service,
		status: result.status,
		postUrl: url,
		imageUrl,
	});
	await appendDeliveryLog(ctx, {
		createdAt: new Date().toISOString(),
		status: "success",
		...logFields,
		message: "Queued in Buffer",
	});
	return { channelId, state };
}

export async function deliverPost(
	ctx: PluginContext,
	content: Record<string, unknown>,
	mode: "manual-unsent" | "manual-confirmed",
): Promise<ChannelResult[]> {
	return handlePublishedContent("posts", content, ctx, "content:afterSave", {
		isNew: false,
		mode,
	});
}

async function buildSettingsPage(
	ctx: PluginContext,
	options?: { refresh?: boolean },
) {
	const accessToken = await ctx.settings.get<string>("accessToken");
	const messageTemplate =
		(await ctx.settings.get<string>("messageTemplate")) ??
		DEFAULT_MESSAGE_TEMPLATE;
	const enabled = (await ctx.settings.get<boolean>("enabled")) ?? true;
	const repostOnRepublish =
		(await ctx.settings.get<boolean>("repostOnRepublish")) === true;
	const savedEnabledChannelIds = normalizeEnabledChannelIds(
		await ctx.kv.get<unknown>("settings:enabledChannelIds"),
	);

	let channels = await loadDiscoveredChannels(ctx);
	if (accessToken && ctx.http && (options?.refresh || channels.length === 0)) {
		channels = await discoverAndPersistChannels(ctx, accessToken);
	}

	const channelIds = channels.map((channel) => channel.id);
	const selectedChannelIds =
		savedEnabledChannelIds === null
			? channelIds
			: savedEnabledChannelIds.filter((id) => channelIds.includes(id));
	const selectedSet = new Set<string>(selectedChannelIds);

	const lastDiscoveredAt = await ctx.kv.get<string>("state:discoveredAt");
	const discoveryError = parseDiscoveryError(
		await ctx.kv.get<unknown>("state:lastDiscoveryError"),
	);
	const deliveryLogs = await loadRecentDeliveryLogs(ctx);

	return {
		blocks: [
			{ type: "header", text: "Emdash to Buffer Settings" },
			{
				type: "section",
				text: "Configure access and posting behavior for Buffer publishing.",
			},
			{
				type: "section",
				text: accessToken
					? "Discover channels from your Buffer account, then toggle which channels receive posts."
					: "Save your Buffer access token first, then click Discover channels.",
				accessory: {
					type: "button",
					action_id: "discover_channels",
					label: "Discover channels",
					style: "secondary",
				},
			},
			{
				type: "fields",
				fields: [
					{
						label: "Access token",
						value: accessToken ? "Configured" : "Not configured",
					},
					{ label: "Discovered channels", value: String(channels.length) },
					{
						label: "Last discovery",
						value:
							lastDiscoveredAt && lastDiscoveredAt.length > 0
								? lastDiscoveredAt
								: "Never",
					},
					{
						label: "Last discovery error",
						value: discoveryError?.message ?? "None",
					},
				],
			},
			{
				type: "table",
				block_id: "channels-table",
				page_action_id: CHANNELS_TABLE_PAGE_ACTION,
				columns: [
					{ key: "name", label: "Channel", format: "text" },
					{ key: "service", label: "Network", format: "badge" },
					{ key: "id", label: "Channel ID", format: "code" },
					{ key: "enabled", label: "Enabled", format: "badge" },
				],
				empty_text: "No channels discovered yet.",
				rows: channels.map((channel) => ({
					name: channel.username
						? `${channel.name} (@${channel.username})`
						: channel.name,
					service: channel.service,
					id: channel.id,
					enabled: selectedSet.has(channel.id) ? "on" : "off",
				})),
			},
			{
				type: "section",
				text: "Review recent publish attempts and clear logs when you want a fresh history.",
				accessory: {
					type: "button",
					action_id: "clear_delivery_logs",
					label: "Clear logs",
					style: "secondary",
				},
			},
			{
				type: "table",
				block_id: "delivery-log-table",
				page_action_id: DELIVERY_LOGS_TABLE_PAGE_ACTION,
				columns: [
					{ key: "when", label: "When", format: "text" },
					{ key: "post", label: "Post", format: "text" },
					{ key: "channel", label: "Channel", format: "code" },
					{ key: "status", label: "Status", format: "badge" },
					{ key: "code", label: "Code", format: "code" },
					{ key: "message", label: "Message", format: "text" },
				],
				empty_text: "No delivery logs yet.",
				rows: deliveryLogs.map((row) => ({
					when: row.createdAt,
					post: row.postSlug || row.postId || "-",
					channel: row.channelId,
					status: row.status,
					code: row.code ?? "-",
					message: row.message,
				})),
			},
			{ type: "divider" },
			{
				type: "form",
				block_id: "buffer-settings",
				fields: [
					{
						type: "secret_input",
						action_id: "accessToken",
						label: "Buffer Access Token",
						has_value: !!accessToken,
					},
					// Block Kit rejects a checkbox with no options, so the field is
					// left out until channels have been discovered.
					...(channels.length > 0
						? [
								{
									type: "checkbox",
									action_id: "enabledChannelIds",
									label: "Enabled channels",
									options: channels.map((channel) => ({
										label: getChannelLabel(channel),
										value: channel.id,
									})),
									initial_value: selectedChannelIds,
								},
							]
						: []),
					{
						type: "text_input",
						action_id: "messageTemplate",
						label: "Message Template",
						multiline: true,
						initial_value: messageTemplate,
					},
					{
						type: "toggle",
						action_id: "enabled",
						label: "Enable Buffer Posting",
						initial_value: enabled,
					},
					{
						type: "toggle",
						action_id: "repostOnRepublish",
						label: "Send again when a published post is republished",
						initial_value: repostOnRepublish,
					},
				],
				submit: { label: "Save Settings", action_id: "save_settings" },
			},
		],
	};
}

function getTokenSaveErrorCode(error: unknown): string {
	if (typeof error !== "object" || error === null || !("code" in error))
		return "unknown";
	switch (error.code) {
		case "PLUGIN_SETTING_ENCRYPTION_KEY_MISSING":
		case "PLUGIN_SETTING_ENCRYPTION_KEY_UNKNOWN":
		case "PLUGIN_SETTING_ENCRYPTION_FAILED":
		case "PLUGIN_SETTING_DECRYPTION_FAILED":
			return error.code;
		default:
			return "unknown";
	}
}

async function saveSettings(
	ctx: PluginContext,
	values: Record<string, unknown>,
) {
	const accessToken =
		typeof values.accessToken === "string" ? values.accessToken.trim() : "";
	// The channel checkbox is only in the form once channels are discovered.
	// Without it, keep the stored selection rather than writing an explicit
	// empty list, which would mean "send to no channels".
	const hasChannelField = Object.hasOwn(values, "enabledChannelIds");
	const enabledChannelIds =
		normalizeEnabledChannelIds(values.enabledChannelIds) ?? [];
	const messageTemplate =
		typeof values.messageTemplate === "string"
			? values.messageTemplate
			: DEFAULT_MESSAGE_TEMPLATE;
	const enabled = typeof values.enabled === "boolean" ? values.enabled : true;
	const repostOnRepublish = values.repostOnRepublish === true;

	if (accessToken.length > 0) {
		try {
			await ctx.settings.set("accessToken", accessToken);
		} catch (error) {
			ctx.log.error("emdash-to-buffer token save failed", {
				code: getTokenSaveErrorCode(error),
			});
			return {
				...(await buildSettingsPage(ctx)),
				toast: {
					type: "error",
					message:
						"Could not save the token. Check the server logs and try again.",
				},
			};
		}
	}

	if (hasChannelField) {
		await ctx.kv.set("settings:enabledChannelIds", enabledChannelIds);
	}
	await ctx.settings.set("messageTemplate", messageTemplate);
	await ctx.settings.set("enabled", enabled);
	await ctx.settings.set("repostOnRepublish", repostOnRepublish);

	return {
		...(await buildSettingsPage(ctx)),
		toast: { type: "success", message: "Settings saved" },
	};
}

async function handleAdminInteraction(
	interaction: AdminInteraction | null,
	ctx: PluginContext,
) {
	if (interaction?.type === "page_load" && interaction.page === "/settings") {
		return buildSettingsPage(ctx);
	}

	if (
		interaction?.type === "block_action" &&
		interaction.action_id === "discover_channels"
	) {
		const accessToken = await ctx.settings.get<string>("accessToken");
		if (!accessToken || !ctx.http) {
			return {
				...(await buildSettingsPage(ctx)),
				toast: {
					type: "error",
					message: "Add and save your Buffer access token first.",
				},
			};
		}

		const channels = await discoverAndPersistChannels(ctx, accessToken);
		const isError = channels.length === 0;
		const discoveryError = parseDiscoveryError(
			await ctx.kv.get<unknown>("state:lastDiscoveryError"),
		);
		return {
			...(await buildSettingsPage(ctx)),
			toast: {
				type: isError ? "error" : "success",
				message: isError
					? (discoveryError?.message ??
						"No Buffer channels found. Verify token permissions and connected channels in Buffer.")
					: `Discovered ${channels.length} Buffer channel${channels.length === 1 ? "" : "s"}.`,
			},
		};
	}

	// Table sorting and "load more" send a block_action with the table's
	// page_action_id. Both tables list every row, so re-render the page.
	if (
		interaction?.type === "block_action" &&
		(interaction.action_id === CHANNELS_TABLE_PAGE_ACTION ||
			interaction.action_id === DELIVERY_LOGS_TABLE_PAGE_ACTION)
	) {
		return buildSettingsPage(ctx);
	}

	if (
		interaction?.type === "block_action" &&
		interaction.action_id === "clear_delivery_logs"
	) {
		const clearedCount = await clearAllDeliveryLogs(ctx);
		return {
			...(await buildSettingsPage(ctx)),
			toast: {
				type: "success",
				message: `Cleared ${clearedCount} delivery log${clearedCount === 1 ? "" : "s"}.`,
			},
		};
	}

	if (
		interaction?.type === "form_submit" &&
		interaction.action_id === "save_settings"
	) {
		return saveSettings(ctx, interaction.values ?? {});
	}

	return { blocks: [] };
}

type DeliveryStatuses = Awaited<ReturnType<typeof readDeliveryStatus>>;

function summarizeDelivery(statuses: DeliveryStatuses): string {
	if (
		statuses.some(({ state }) => state === "unknown" || state === "in_flight")
	)
		return "Outcome unknown";
	const queued = statuses.filter(({ state }) => state === "queued").length;
	if (queued > 0)
		return queued === statuses.length ? "Queued in Buffer" : "Partially queued";
	return statuses.some(({ state }) => state === "failed")
		? "Failed"
		: "Not sent";
}

function editorDeliveryAvailability(
	published: boolean,
	enabled: boolean,
	token: string | undefined | null,
	channelCount: number,
): string | undefined {
	if (!published) return "Publish this post before sending to Buffer.";
	if (!enabled) return "Buffer posting is disabled in plugin settings.";
	if (!token) return "Add a Buffer access token in plugin settings.";
	if (channelCount === 0) return "No enabled Buffer channels found.";
}

function classifyEditorTargets(
	statuses: DeliveryStatuses,
	channels: { name?: string }[],
) {
	const normalTargets: string[] = [];
	const resendTargets: string[] = [];
	for (const [index, status] of statuses.entries()) {
		const name = channels[index]?.name ?? status.channelId;
		switch (status.state) {
			case "unsent":
				normalTargets.push(name);
				break;
			case "queued":
			case "unknown":
				resendTargets.push(name);
				break;
			case "failed":
				(status.previouslyQueued ? resendTargets : normalTargets).push(name);
				break;
		}
	}
	return { normalTargets, resendTargets };
}

function renderEditorSendControls(
	statuses: DeliveryStatuses,
	channels: BufferChannel[],
) {
	const { normalTargets, resendTargets } = classifyEditorTargets(
		statuses,
		channels,
	);
	const blocks = [
		{
			type: "section" as const,
			text: `Normal send targets: ${normalTargets.join(", ") || "none"}`,
		},
		{
			type: "section" as const,
			text: `Confirmed resend targets: ${resendTargets.join(", ") || "none"}`,
		},
	];
	const elements = [];
	if (normalTargets.length) {
		elements.push({
			type: "button" as const,
			action_id: "send_unsent",
			label: "Send unsent channels",
			style: "primary" as const,
		});
	}
	if (resendTargets.length) {
		elements.push({
			type: "button" as const,
			action_id: "resend_confirmed",
			label: "Resend or retry",
			confirm: {
				title: "Resend to Buffer?",
				text: "This may create duplicate posts, including for outcomes that are unknown.",
				confirm: "Resend",
				deny: "Cancel",
			},
		});
	}
	return elements.length
		? [...blocks, { type: "actions" as const, elements }]
		: blocks;
}

async function sendFromEditor(
	ctx: PluginContext,
	post: { status: string },
	input: AdminInteraction | null,
) {
	if (post.status !== "published" || input?.type !== "block_action") return;
	switch (input.action_id) {
		case "send_unsent":
			await deliverPost(ctx, { ...post }, "manual-unsent");
			break;
		case "resend_confirmed":
			await deliverPost(ctx, { ...post }, "manual-confirmed");
			break;
	}
}

function editorStatusFields(
	statuses: DeliveryStatuses,
	channels: BufferChannel[],
) {
	return statuses.map((status, index) => ({
		label: channels[index]?.name ?? status.channelId,
		value: [
			status.state,
			"timestamp" in status ? status.timestamp : null,
			"error" in status ? status.error : null,
		]
			.filter(Boolean)
			.join(" · "),
	}));
}

export const pluginDefinition = {
	hooks: {
		"content:afterSave": {
			errorPolicy: "continue" as const,
			handler: handleAfterSave,
		},
		"content:afterPublish": {
			errorPolicy: "continue" as const,
			handler: handleAfterPublish,
		},
	},
	routes: {
		"editor/buffer": {
			permission: "content:edit_own",
			handler: async (routeCtx: SandboxedRouteContext, ctx: PluginContext) => {
				const entry = routeCtx.ui?.entry;
				if (
					routeCtx.ui?.surface !== "content-editor-panel" ||
					entry?.collection !== "posts"
				) {
					return { blocks: [] };
				}
				const post = await ctx.content?.get("posts", entry.id);
				if (!post)
					return { blocks: [{ type: "section", text: "Post not found." }] };
				const title =
					typeof post.data.title === "string" ? post.data.title : post.slug;
				await sendFromEditor(
					ctx,
					post,
					routeCtx.input as AdminInteraction | null,
				);
				const token = await ctx.settings.get<string>("accessToken");
				const enabled = (await ctx.settings.get<boolean>("enabled")) ?? true;
				const channels = token
					? await getChannelsForPublishing(ctx, token)
					: [];
				const statuses = await readDeliveryStatus(
					ctx,
					entry.id,
					channels.map((channel) => channel.id),
				);
				const skip = await ctx.kv.get<string>(
					`state:automaticSkip:${entry.id}`,
				);
				const unavailable = editorDeliveryAvailability(
					post.status === "published",
					enabled,
					token,
					channels.length,
				);
				const fields = editorStatusFields(statuses, channels);
				return {
					blocks: [
						{ type: "header", text: title || "Buffer delivery" },
						{
							type: "section",
							text: unavailable ?? summarizeDelivery(statuses),
						},
						...(skip
							? [
									{
										type: "section",
										text: `Automatic delivery skipped: ${skip}`,
									},
								]
							: []),
						...(fields.length ? [{ type: "fields", fields }] : []),
						...(unavailable
							? []
							: renderEditorSendControls(statuses, channels)),
					],
				};
			},
		},
		admin: {
			handler: async (routeCtx: { input: unknown }, ctx: PluginContext) => {
				const interaction = (routeCtx.input as AdminInteraction | null) ?? null;
				return handleAdminInteraction(interaction, ctx);
			},
		},
	},
} satisfies SandboxedPlugin;
