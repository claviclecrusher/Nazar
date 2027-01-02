/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import * as http from 'node:http';
import Module, { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { startOllamaMock } from './e2e/ollamaMock.mjs';

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? { env: {}, l10n: { t: (text: string, ...values: unknown[]) => text.replace(/\{(\d)\}/g, (_, index) => String(values[index])) } } : load(request, ...rest);
const { agentLoop, complete, completeCode, describeProblem } = require('../out/model.js');
const { Ollama } = require('../out/ollama.js');
const { openDownload } = require('../out/serverRequest.js');
const { addressesToTry, findServers, isAtLeast, parseAddress } = require('../out/modelServers.js');

const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) };
const model = 'muse-glimmer-1.5:30b';
const details = { size: 19e9, details: { parameter_size: '30.5B', quantization_level: 'Q4_K' }, capabilities: ['completion', 'tools', 'thinking', 'vision'], thinking: { values: ['low', 'medium', 'high', 'xhigh'], default: 'xhigh' } };
const readFile = { name: 'read_file', description: '', input_schema: { type: 'object', properties: { path: { type: 'string', description: '' } }, required: ['path'], additionalProperties: false } };
const pick = (url: string, run = {}) => ({ provider: 'local', kind: 'ollama', model, baseUrl: `${url}/v1`, run: { unloadAfter: 15, contextLength: 64_000, effort: '', ...run } });

/** What the chat shows and does with `turns`. */
async function chat(chosen: object, turns: readonly object[] = [{ role: 'user', content: 'Read.' }]) {
	const out = { text: '', statuses: [] as string[], read: [] as string[], tokens: 0 };
	const ignore = () => undefined;
	await agentLoop({
		pick: chosen, system: 'system', workspace: 'workspace', turns, tools: () => [readFile], maxRounds: 3,
		runTool: async (_name: string, { path }: { path: string }) => {
			out.read.push(path);
			return { ok: true, text: `content of ${path}` };
		},
		takeMessage: ignore, takeNote: ignore, onProgress: ignore, onNotice: ignore,
		onText: (text: string) => out.text += text, onStatus: (status: string) => out.statuses.push(status), onUsage: (tokens: number) => out.tokens = tokens,
	}, token);
	return out;
}

test('a conversation with tools through the API of Ollama', async () => {
	const ollama = await startOllamaMock({ models: { [model]: details }, script: [[{ thinking: 'I have to look.' }, { text: 'Looking.' }, { tool: 'read_file', input: { path: 'a.py' } }], [{ text: 'It is fine.' }]] });
	try {
		const image = { mediaType: 'image/png', data: 'AAAA' };
		const { text, statuses, read, tokens } = await chat(pick(ollama.url, { effort: 'medium' }), [{ role: 'user', content: 'Read \u{1f680}'.slice(0, -1), images: [image] }]);
		const requests = ollama.requests.filter(({ path }) => path === '/api/chat').map(({ body }) => body);
		assert.deepStrictEqual({ text, statuses, read, hasTokens: tokens > 0 }, {
			text: 'Looking.\n\nIt is fine.', statuses: ['Thinking…', 'Loading the model into memory…', 'Thinking…', 'Thinking…'], read: ['a.py'], hasTokens: true,
		});
		const { messages, tools, ...rest } = requests[1];
		assert.deepStrictEqual(rest, { model, think: 'medium', keep_alive: '15m', truncate: false, shift: false, options: { num_ctx: 64_000 }, stream: true });
		assert.deepStrictEqual(tools.map((tool: { function: { name: string } }) => tool.function.name), ['read_file']);
		const id = messages[2].tool_calls[0].id;
		assert.deepStrictEqual(messages, [
			{ role: 'system', content: 'system\n\nworkspace' },
			{ role: 'user', content: 'Read \ufffd', images: ['AAAA'] },
			{ role: 'assistant', content: 'Looking.', thinking: 'I have to look.', tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: { path: 'a.py' } } }] },
			{ role: 'tool', content: 'content of a.py', tool_call_id: id, tool_name: 'read_file' },
		]);
	} finally {
		await ollama.close();
	}
});

test('a level of thinking that the model does not have is left out, and short answers come without thinking', async () => {
	const ollama = await startOllamaMock({ models: { [model]: { ...details, thinking: undefined } } });
	try {
		assert.strictEqual(await complete(pick(ollama.url, { effort: 'medium', contextLength: 0 }), 'system', 'user', token), 'Hello.');
		assert.deepStrictEqual(await completeCode(pick(ollama.url), 'system', 'user', token), { text: 'Hello.', cutOff: false });
		const [whole, quick] = ollama.requests.filter(({ path }) => path === '/api/chat').map(({ body }) => body);
		assert.deepStrictEqual([whole.think, whole.options, quick.think, quick.options], [undefined, {}, false, { num_ctx: 64_000, num_predict: 1280 }]);
	} finally {
		await ollama.close();
	}
});

test('a completion loads the model and does not wait for it', async () => {
	const ollama = await startOllamaMock({ models: { [model]: details }, script: [[{ text: 'x = 1' }]], loadPause: 100 });
	try {
		const first = await completeCode(pick(ollama.url), 'system', 'user', token);
		const second = await completeCode(pick(ollama.url), 'system', 'user', token);
		await new Promise(resolve => setTimeout(resolve, 300));
		const third = await completeCode(pick(ollama.url), 'system', 'user', token);
		assert.deepStrictEqual([first.text, second.text, third.text, ollama.requests.filter(({ path }) => /generate|chat/.test(path)).map(({ path, body }) => [path, body.keep_alive, body.options.num_ctx])], [
			'', '', 'x = 1', [['/api/generate', '15m', 64_000], ['/api/chat', '15m', 64_000]],
		]);
	} finally {
		await ollama.close();
	}
});

test('a model leaves the memory after the last question, and at once when it is told to', async () => {
	const ollama = await startOllamaMock({ models: { [model]: details }, minute: 20 });
	try {
		const client = new Ollama(`${ollama.url}/v1`);
		const inMemory = async () => (await client.loaded()).map(({ name, contextLength }: { name: string; contextLength: number }) => [name, contextLength]);
		const seen: unknown[] = [await inMemory()];
		await complete(pick(ollama.url), '', 'user', token);
		seen.push(await inMemory());
		await new Promise(resolve => setTimeout(resolve, 200));
		await complete(pick(ollama.url), '', 'user', token);
		await new Promise(resolve => setTimeout(resolve, 200));
		// 400 ms after the first question, but not 300 after the second.
		seen.push(await inMemory());
		await new Promise(resolve => setTimeout(resolve, 250));
		seen.push(await inMemory());
		await complete(pick(ollama.url), '', 'user', token);
		await client.unload(model);
		seen.push(await inMemory());
		assert.deepStrictEqual(seen, [[], [[model, 64_000]], [[model, 64_000]], [], []]);
	} finally {
		await ollama.close();
	}
});

test('a download tells how far it is, can be stopped, and says what went wrong', async () => {
	const ollama = await startOllamaMock({ pullSteps: 4, pullPause: 30 });
	try {
		const client = new Ollama(`${ollama.url}/v1`);
		const parts: number[] = [];
		await client.pull(model, new AbortController().signal, ({ completed, total }: { completed: number; total: number }) => total && parts.push(completed / total));
		assert.deepStrictEqual([[...new Set(parts)], (await client.models(1000)).map(({ name }: { name: string }) => name)], [[0.25, 0.5, 0.75, 1], [model]]);
		const source = new AbortController();
		await assert.rejects(client.pull('other', source.signal, () => source.abort()), { name: 'AbortError' });
		await assert.rejects(client.pull('missing', new AbortController().signal, () => undefined), { message: 'pull model manifest: file does not exist' });
	} finally {
		await ollama.close();
	}
});

test('what the user is told when Ollama cannot answer', async () => {
	const ollama = await startOllamaMock({ models: { [model]: details, plain: { capabilities: ['completion'] } } });
	const told = (chosen: object, turns?: readonly object[]) => chat(chosen, turns).then(() => undefined, error => describeProblem(error, 'local'));
	const kinds = [
		await told({ ...pick(ollama.url), model: 'gone' }),
		await told({ ...pick(ollama.url), model: 'plain' }),
		await told(pick(ollama.url, { contextLength: 100 }), [{ role: 'user', content: 'long '.repeat(200) }]),
	];
	await ollama.close();
	kinds.push(await told(pick(ollama.url)));
	// Ends in the middle of an answer.
	const broken = http.createServer((request, response) => request.resume().on('end', () => request.url === '/api/chat' ? response.end('{"message":{"content":"Hel"},"done":false}\n') : response.end('{"models":[]}')));
	await new Promise<void>(resolve => broken.listen(0, '127.0.0.1', resolve));
	kinds.push(await told(pick(`http://127.0.0.1:${(broken.address() as AddressInfo).port}`)));
	broken.close();
	assert.deepStrictEqual(kinds.map(problem => [problem?.kind, /cannot use tools|too long|does not know|No local model server/.exec(problem?.message ?? '')?.[0]]), [
		['noModel', 'does not know'], ['noModel', 'cannot use tools'], ['other', 'too long'], ['unreachable', 'No local model server'], ['unreachable', 'No local model server'],
	]);
});

test('the servers that are found, and what they are', async () => {
	const ollama = await startOllamaMock({ models: { [model]: details, 'bge-m3:latest': { capabilities: ['embedding'] }, 'big:cloud': { remote_host: 'https://ollama.com:443' } } });
	const serve = async (answer: (response: http.ServerResponse, path: string) => void) => {
		const server = http.createServer((request, response) => answer(response, request.url!));
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => server.close() };
	};
	const list = (owner: string) => (response: http.ServerResponse, path: string) => path === '/v1/models' ? response.end(JSON.stringify({ object: 'list', data: [{ id: `of ${owner}`, owned_by: owner }] })) : response.writeHead(404).end();
	const others = await Promise.all([serve(list('vllm')), serve(list('llamacpp')), serve(response => response.end('<html></html>')), serve(response => response.writeHead(401).end()), serve(response => response.writeHead(404).end())]);
	try {
		const found = await findServers([{ baseUrl: `${ollama.url}/v1`, isGiven: false }, ...others.map(({ baseUrl }) => ({ baseUrl, isGiven: false })), { baseUrl: others[4].baseUrl, isGiven: true }]);
		assert.deepStrictEqual(found.map(({ kind, version, models, problem }: { kind: string; version?: string; models: { id: string }[]; problem?: unknown }) => [kind, version, models.map(({ id }) => id), !!problem]), [
			['ollama', '0.40.26', ['big:cloud', model], false], ['vllm', undefined, ['of vllm'], false], ['llamacpp', undefined, ['of llamacpp'], false], ['other', undefined, [], true], ['other', undefined, [], true],
		]);
	} finally {
		others.forEach(server => server.close());
		await ollama.close();
	}
});

test('a download from a server that closes the connection after it', async () => {
	const size = 5_000_000;
	const server = http.createServer((request, response) => request.url === '/latest' ? response.writeHead(302, { location: '/file' }).end()
		: request.url === '/file' ? response.writeHead(200, { connection: 'close', 'content-length': size }).end(Buffer.alloc(size)) : response.writeHead(404).end());
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	try {
		const download = await openDownload(`${url}/latest`, new AbortController().signal);
		// Read slowly: everything was sent long before.
		await new Promise(resolve => setTimeout(resolve, 200));
		let bytes = 0;
		for await (const piece of download.content) {
			bytes += piece.length;
		}
		const missing = await openDownload(`${url}/missing`, new AbortController().signal).catch((error: { status: number }) => error.status);
		assert.deepStrictEqual([download.size, bytes, missing], [size, size, 404]);
	} finally {
		server.close();
	}
});

test('addresses and versions', () => {
	assert.deepStrictEqual(addressesToTry([{ baseUrl: 'http://localhost:11434/v1', isGiven: false }, { baseUrl: 'http://10.0.0.2:8000/v1', isGiven: true }], true).map(({ baseUrl }: { baseUrl: string }) => baseUrl),
		['http://localhost:11434/v1', 'http://10.0.0.2:8000/v1', 'http://127.0.0.1:8000/v1', 'http://127.0.0.1:8080/v1', 'http://127.0.0.1:1234/v1']);
	assert.deepStrictEqual(['10.0.0.2:8000', ' http://10.0.0.2:8000 ', 'https://a.b/api/v1/', 'ftp://a'].map(parseAddress), [undefined, 'http://10.0.0.2:8000/v1', 'https://a.b/api/v1', undefined]);
	assert.deepStrictEqual(['0.40.25', '0.41.0-rc3', '1.0', '0.40.9', '0.9.30'].map(version => isAtLeast(version, '0.40.25')), [true, true, true, false, false]);
});
