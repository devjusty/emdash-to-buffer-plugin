import type { PluginContext } from "emdash/plugin";
import type { DeliveryState } from "./types.js";

export type Mode =
	| "automatic"
	| "republish"
	| "manual-unsent"
	| "manual-confirmed";
export type Claim = {
	acquired: true;
	key: string;
	version: string;
	state: DeliveryState;
};
export type Refusal = { acquired: false; reason: string };

function keyFor(postId: string, channelId: string): string {
	return `state:channel:${encodeURIComponent(postId)}:${encodeURIComponent(channelId)}`;
}

export async function claimDelivery(
	ctx: PluginContext,
	postId: string,
	channelId: string,
	revision: string,
	mode: Mode,
): Promise<Claim | Refusal> {
	const key = keyFor(postId, channelId);
	const current = await ctx.kv.getVersioned<DeliveryState>(key);
	const legacy = !current && (await ctx.kv.get(`state:delivered:${postId}`));
	const previous = current?.value;
	const reason = getClaimRefusal(previous, Boolean(legacy), revision, mode);
	if (reason) return { acquired: false, reason };
	const state: DeliveryState = {
		postId,
		channelId,
		revision,
		attemptId: crypto.randomUUID(),
		state: "in_flight",
		timestamp: new Date().toISOString(),
		// An accepted confirmed resend already has potentially queued history.
		previouslyQueued:
			mode === "manual-confirmed" ||
			previous?.previouslyQueued ||
			previous?.state === "queued",
	};
	const result = await ctx.kv.compareAndSet(
		key,
		current?.revision ?? null,
		state,
	);
	return result.applied
		? { acquired: true, key, version: result.revision, state }
		: { acquired: false, reason: "claim contention" };
}

const existingClaimRefusals: Record<
	Mode,
	(previous: DeliveryState, revision: string) => string | undefined
> = {
	"manual-confirmed": (previous) =>
		previous.state === "failed" && !previous.previouslyQueued
			? "use normal send"
			: undefined,
	republish: (previous, revision) =>
		previous.revision === revision ? "revision already attempted" : undefined,
	"manual-unsent": (previous) =>
		previous.previouslyQueued || previous.state === "queued"
			? "already queued"
			: undefined,
	automatic: (previous) =>
		previous.state === "queued" ? "already queued" : "already attempted",
};

function getClaimRefusal(
	previous: DeliveryState | undefined,
	legacy: boolean,
	revision: string,
	mode: Mode,
): string | undefined {
	if (previous?.state === "in_flight") return "in flight";
	if (legacy) return mode === "manual-confirmed" ? undefined : "legacy claim";
	if (!previous)
		return mode === "manual-confirmed" ? "use normal send" : undefined;
	if (previous.state === "unknown" && mode !== "manual-confirmed")
		return "unknown outcome";

	return existingClaimRefusals[mode](previous, revision);
}

export async function finishDelivery(
	ctx: PluginContext,
	claim: Claim,
	outcome: { state: "queued" | "failed" | "unknown"; error?: string },
): Promise<boolean> {
	const result = await ctx.kv.compareAndSet(claim.key, claim.version, {
		...claim.state,
		...outcome,
		timestamp: new Date().toISOString(),
		previouslyQueued:
			claim.state.previouslyQueued || outcome.state === "queued",
	});
	return result.applied;
}

export async function readDeliveryStatus(
	ctx: PluginContext,
	postId: string,
	channelIds: string[],
): Promise<
	Array<
		| DeliveryState
		| { postId: string; channelId: string; state: "unsent" | "unknown" }
	>
> {
	const legacy = await ctx.kv.get(`state:delivered:${postId}`);
	return Promise.all(
		channelIds.map(async (channelId) => {
			const state = await ctx.kv.get<DeliveryState>(keyFor(postId, channelId));
			return (
				state ?? {
					postId,
					channelId,
					state: legacy ? ("unknown" as const) : ("unsent" as const),
				}
			);
		}),
	);
}
