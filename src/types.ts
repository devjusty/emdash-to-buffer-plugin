// This file defines TypeScript interfaces for the data structures used in the EmDash to Buffer plugin.
export interface BufferTemplateData {
	title: string;
	url: string;
	excerpt: string;
}

// This interface represents the result of sending a post to Buffer, including whether it was successful and any relevant status or error information.
export interface BufferSendResult {
	ok: boolean;
	outcome?: "failed" | "unknown";
	status?: number;
	error?: string;
}

export interface DeliveryState {
	postId: string;
	channelId: string;
	revision: string;
	attemptId: string;
	state: "in_flight" | "queued" | "failed" | "unknown";
	timestamp: string;
	previouslyQueued?: boolean;
	error?: string;
}

export interface DeliveryLogRecord {
	createdAt: string;
	status: "success" | "failed" | "unknown" | "skipped";
	postId: string;
	postSlug: string;
	channelId: string;
	channelService?: string;
	code?: string;
	message: string;
}
