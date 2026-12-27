// Bounded, non-streaming requests to a compatible endpoint. Never forward error bodies or follow redirects.

import type { RequestAuth } from "./contract.ts";

type Operation =
	| { kind: "list" }
	| { kind: "test"; model: string; maxTokensField?: "max_tokens" | "max_completion_tokens" };

const LIMIT = 2 * 1024 * 1024;

/** List the endpoint's IDs or check for an actual model response to a fixed prompt. */
export async function probeEndpoint(
	base: string,
	api: string,
	auth: RequestAuth["auth"],
	operation: Operation,
	signal?: AbortSignal,
) {
	const anthropic = api === "anthropic-messages";
	const responses = api === "openai-responses";
	if (!anthropic && !responses && api !== "openai-completions") return { status: 0, ids: [] };
	try {
		const url = new URL(base);
		const prefix = url.pathname.replace(/\/+$/, "");
		const root = anthropic && !prefix.endsWith("/v1") ? [prefix, "v1"].join("/") : prefix;
		const headers = new Headers({ Accept: "application/json" });
		if (anthropic) headers.set("anthropic-version", "2023-06-01");
		if (auth.apiKey) {
			if (anthropic) headers.set("x-api-key", auth.apiKey);
			else headers.set("Authorization", `Bearer ${auth.apiKey}`);
		}
		for (const [name, value] of Object.entries(auth.headers ?? {})) {
			if (value === null) headers.delete(name);
			else headers.set(name, value);
		}
		let body: string | undefined;
		if (operation.kind === "list") url.pathname = [root, "models"].join("/");
		else {
			url.pathname = root + (anthropic ? "/messages" : responses ? "/responses" : "/chat/completions");
			headers.set("Content-Type", "application/json");
			const prompt = "Reply OK.";
			const limit = anthropic ? "max_tokens" : (operation.maxTokensField ?? "max_completion_tokens");
			const messages = [{ role: "user", content: prompt }];
			body = JSON.stringify({
				model: operation.model,
				...(responses ? { input: prompt, max_output_tokens: 32, store: false } : { messages, [limit]: 32 }),
			});
		}
		const timeout = AbortSignal.timeout(15000);
		const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const ids = new Set<string>();
		const cursors = new Set<string>();
		// All pages share the deadline and byte budget. Never follow a URL supplied by the gateway.
		let size = 0;
		for (;;) {
			const response = await fetch(url, {
				method: body === undefined ? "GET" : "POST",
				headers,
				body,
				redirect: "manual",
				signal: requestSignal,
			});
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				return { status: response.status, ids: [] };
			}
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let text = "";
			for (;;) {
				const part = await reader.read();
				if (part.done) break;
				size += part.value.byteLength;
				if (size > LIMIT) {
					await reader.cancel();
					return { status: 0, ids: [] };
				}
				text += decoder.decode(part.value, { stream: true });
			}
			const payload: unknown = JSON.parse(text + decoder.decode());
			if (!record(payload) || payload.error) return { status: 0, ids: [] };
			if (operation.kind === "list") {
				if (!Array.isArray(payload.data)) return { status: 0, ids: [] };
				for (const row of payload.data) {
					if (
						record(row) &&
						typeof row.id === "string" &&
						row.id.trim() &&
						row.id.length <= 512 &&
						!/[\r\n]/.test(row.id) &&
						(!auth.apiKey || row.id.trim() !== auth.apiKey)
					)
						ids.add(row.id.trim());
				}
				if (anthropic && payload.has_more === true) {
					const cursor = payload.last_id;
					if (typeof cursor !== "string" || !cursor.trim() || cursors.has(cursor)) return { status: 0, ids: [] };
					cursors.add(cursor);
					url.searchParams.set("after_id", cursor);
					continue;
				}
				return { status: 200, ids: [...ids] };
			}
			const ok = hasReply(api, payload);
			return { status: ok ? 200 : 0, ids: [] };
		}
	} catch {
		signal?.throwIfAborted();
		return { status: 0, ids: [] };
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A successful HTTP status alone can also mean a proxy login page or an empty completion. */
function hasReply(api: string, payload: Record<string, unknown>): boolean {
	if (api === "anthropic-messages") return containsText(payload.content, "text");
	if (api === "openai-responses") {
		return (
			payload.status === "completed" &&
			Array.isArray(payload.output) &&
			payload.output.some(
				(item: unknown) => record(item) && item.type === "message" && containsText(item.content, "output_text"),
			)
		);
	}
	return (
		Array.isArray(payload.choices) &&
		payload.choices.some(
			(choice: unknown) =>
				record(choice) &&
				record(choice.message) &&
				typeof choice.message.content === "string" &&
				choice.message.content.trim().length > 0,
		)
	);
}

function containsText(parts: unknown, type: string): boolean {
	return (
		Array.isArray(parts) &&
		parts.some(
			(part: unknown) =>
				record(part) && part.type === type && typeof part.text === "string" && part.text.trim().length > 0,
		)
	);
}
