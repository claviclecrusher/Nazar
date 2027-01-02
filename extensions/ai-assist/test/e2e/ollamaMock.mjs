/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// A stand-in for Ollama with the parts of its API that AI Assist uses, as docs.ollama.com describes them: models go
// into memory with the first request and leave it `keep_alive` after the last one, a conversation that is longer than
// `num_ctx` is refused with `truncate: false`, and a download tells how far it is.

import * as http from 'node:http';

const seconds = { s: 1, m: 60, h: 3600 };

/** Milliseconds of a `keep_alive`, or undefined for ever. */
function milliseconds(keepAlive) {
	const value = keepAlive === undefined ? 300 : typeof keepAlive === 'number' ? keepAlive : Number.parseFloat(keepAlive) * seconds[/[smh]$/.exec(keepAlive)?.[0] ?? 's'];
	return value < 0 ? undefined : value * 1000;
}

/**
 * @param {{ models?: Record<string, object>, script?: object[][], version?: string, port?: number, minute?: number, pullSteps?: number, pullPause?: number, loadPause?: number }} options
 * `models` are those on the disk, with what /api/tags tells about them. `script` is what a model does in each round: parts
 * that are `{ text }`, `{ thinking }`, `{ tool, input }` or `{ wait }`. `minute` is how many milliseconds a minute of
 * `keep_alive` takes.
 * @returns {Promise<{ url: string, requests: { path: string, body: any }[], loaded: Map<string, any>, close(): Promise<void> }>}
 */
export async function startOllamaMock({ models = {}, script = [[{ text: 'Hello.' }]], version = '0.40.26', port = 0, minute = 60_000, pullSteps = 10, pullPause = 20, loadPause = 0 } = {}) {
	const disk = new Map(Object.entries(models));
	const loaded = new Map();
	const requests = [];
	const pause = time => new Promise(resolve => setTimeout(resolve, time));

	function touch(model, { keep_alive, options }) {
		const before = loaded.get(model);
		clearTimeout(before?.timer);
		const time = milliseconds(keep_alive);
		if (time === 0) {
			loaded.delete(model);
			return;
		}
		loaded.set(model, {
			context: options?.num_ctx ?? before?.context ?? 4096,
			expires: new Date(Date.now() + (time ?? 1e13)),
			timer: time === undefined ? undefined : setTimeout(() => loaded.delete(model), time * minute / 60_000).unref(),
		});
	}

	async function chat(response, body) {
		const fail = (status, error) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
		const details = disk.get(body.model);
		if (!details) {
			return fail(404, `model '${body.model}' not found`);
		}
		if (body.tools?.length && details.capabilities && !details.capabilities.includes('tools')) {
			return fail(400, `registry.ollama.ai/library/${body.model} does not support tools`);
		}
		touch(body.model, body);
		const tokens = Math.ceil(JSON.stringify(body.messages).length / 4);
		if (tokens > loaded.get(body.model).context && body.truncate === false) {
			return fail(400, 'the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length');
		}
		const send = message => response.write(`${JSON.stringify({ model: body.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '', ...message }, done: false })}\n`);
		response.writeHead(200, { 'content-type': 'application/x-ndjson' });
		for (const part of script[Math.min(body.messages.filter(({ role }) => role === 'tool').length, script.length - 1)]) {
			if (part.wait) {
				await pause(part.wait);
			} else if (part.thinking) {
				part.thinking.match(/[\s\S]{1,7}/g).forEach(thinking => send({ thinking }));
			} else if (part.text) {
				part.text.match(/[\s\S]{1,7}/g).forEach(content => send({ content }));
			} else {
				send({ tool_calls: [{ id: `call_${requests.length}`, function: { index: 0, name: part.tool, arguments: part.input } }] });
			}
		}
		response.end(`${JSON.stringify({ model: body.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: tokens, eval_count: 10 })}\n`);
	}

	async function pull(response, { model }) {
		const send = data => response.write(`${JSON.stringify(data)}\n`);
		response.writeHead(200, { 'content-type': 'application/x-ndjson' });
		send({ status: 'pulling manifest' });
		if (/missing/.test(model)) {
			response.end(`${JSON.stringify({ error: 'pull model manifest: file does not exist' })}\n`);
			return;
		}
		const total = 19_000_000_000;
		for (let step = 1; step <= pullSteps && !response.destroyed; step++) {
			send({ status: 'pulling 0123456789ab', digest: 'sha256:0123456789ab', total, completed: total * step / pullSteps });
			await pause(pullPause);
		}
		if (!response.destroyed) {
			disk.set(model, { size: total, details: { parameter_size: '30.5B', quantization_level: 'Q4_K' }, capabilities: ['completion', 'tools', 'thinking', 'vision'] });
			send({ status: 'verifying sha256 digest' });
			response.end(`${JSON.stringify({ status: 'success' })}\n`);
		}
	}

	const server = http.createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) {
			chunks.push(chunk);
		}
		const text = Buffer.concat(chunks).toString('utf8');
		const body = text ? JSON.parse(text) : undefined;
		const path = new URL(request.url, 'http://localhost').pathname;
		requests.push({ path, body, key: request.headers.authorization });
		const answer = (data, status = 200) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
		switch (`${request.method} ${path}`) {
			case 'GET /log': return answer(requests);
			case 'GET /api/version': return answer({ version });
			case 'GET /api/tags': return answer({ models: [...disk].map(([name, details]) => ({ name, model: name, modified_at: '2027-01-01T00:00:00Z', digest: 'abc', ...details })) });
			case 'GET /v1/models': return answer({ object: 'list', data: [...disk.keys()].map(id => ({ id, object: 'model', created: 0, owned_by: 'library' })) });
			case 'GET /api/ps': return answer({ models: [...loaded].map(([name, { context, expires }]) => ({ name, model: name, size: 24_000_000_000, size_vram: 24_000_000_000, expires_at: expires.toISOString(), context_length: context })) });
			case 'POST /api/show': return disk.has(body.model) ? answer({ capabilities: disk.get(body.model).capabilities, thinking: disk.get(body.model).thinking }) : answer({ error: `model '${body.model}' not found` }, 404);
			case 'POST /api/generate': {
				if (body.keep_alive !== 0) {
					await pause(loadPause);
				}
				touch(body.model, body);
				return answer({ model: body.model, response: '', done: true, done_reason: body.keep_alive === 0 ? 'unload' : 'load' });
			}
			case 'POST /api/chat': return chat(response, body);
			case 'POST /api/pull': return pull(response, body);
			case 'DELETE /api/delete': return disk.delete(body.model) ? answer({}) : answer({ error: 'model not found' }, 404);
		}
		return answer({ error: 'not found' }, 404);
	});
	await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
	return {
		url: `http://127.0.0.1:${server.address().port}`, requests, loaded,
		close: () => new Promise(resolve => {
			server.closeAllConnections();
			server.close(() => resolve());
		}),
	};
}
