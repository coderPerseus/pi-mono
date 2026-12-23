// A loopback gateway exercises each wire format and rejects errors without exposing the response.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it } from "node:test";
import { probeEndpoint } from "../compatible-probe.ts";

it("tests Responses and Messages on their own routes and reports only safe failures", async () => {
	const seen: string[] = [];
	const server = createServer(async (req, res) => {
		seen.push(`${req.url} ${req.headers.authorization ?? req.headers["x-api-key"]} ${req.headers["x-test"]}`);
		switch (req.url) {
			case "/v1/responses":
				res.end(
					JSON.stringify({
						status: "completed",
						output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
					}),
				);
				break;
			case "/v1/messages":
				res.end(JSON.stringify({ content: [{ type: "text", text: "OK" }] }));
				break;
			case "/deny/models":
				res.writeHead(401).end("secret error");
				break;
			case "/move/models":
				res.writeHead(302, { Location: "/other" }).end();
				break;
			case "/huge/models":
				res.end(JSON.stringify({ data: [], extra: "a".repeat(2100000) }));
				break;
			default:
				res.end("<html>Log in</html>");
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const auth = { apiKey: "key", headers: { "x-test": "custom" } };
		const test = { kind: "test", model: "chat" } as const;
		assert.equal((await probeEndpoint(`${base}/v1`, "openai-responses", auth, test)).status, 200);
		assert.equal((await probeEndpoint(base, "anthropic-messages", auth, test)).status, 200);
		assert.deepEqual(seen, ["/v1/responses Bearer key custom", "/v1/messages key custom"]);
		for (const [path, status] of Object.entries({ deny: 401, move: 302, huge: 0, html: 0 })) {
			assert.deepEqual(await probeEndpoint(new URL(path, base).href, "openai-completions", auth, { kind: "list" }), {
				status,
				ids: [],
			});
		}
		assert.equal(seen.length, 6);
	} finally {
		server.close();
	}
});
