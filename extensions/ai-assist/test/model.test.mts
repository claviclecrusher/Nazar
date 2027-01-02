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

const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? { env: {}, l10n: { t: (text: string, ...values: unknown[]) => text.replace(/\{(\d)\}/g, (_, index) => String(values[index])) } } : load(request, ...rest);
const { agentLoop, complete, describeProblem } = require('../out/model.js');
const { ThoughtFilter, withoutThoughts } = require('../out/thoughts.js');

const readFile = { name: 'read_file', description: '', input_schema: { type: 'object', properties: { path: { type: 'string', description: '' } }, required: ['path'], additionalProperties: false } };

/** The files that are read when a local server sends these pieces of tool calls. */
async function filesRead(pieces: readonly object[]): Promise<string[]> {
	let requests = 0;
	const server = http.createServer((request, response) => {
		let body = '';
		request.on('data', data => body += data).on('end', () => {
			try {
				// As llama.cpp does with the calls of earlier rounds.
				JSON.parse(body).messages.forEach((message: { tool_calls?: { function: { arguments: string } }[] }) => message.tool_calls?.forEach(call => JSON.parse(call.function.arguments)));
			} catch {
				response.writeHead(400).end();
				return;
			}
			const send = (delta: object, finish: string | null = null) => response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			if (requests++) {
				send({ content: 'Done.' }, 'stop');
			} else {
				pieces.forEach(piece => send({ tool_calls: [piece] }));
				send({}, 'tool_calls');
			}
			response.end('data: [DONE]\n\n');
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const files: string[] = [];
	const ignore = () => undefined;
	try {
		await agentLoop({
			pick: { provider: 'local', model: 'mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` },
			system: '', workspace: '', turns: [{ role: 'user', content: 'Read.' }], tools: () => [readFile], maxRounds: 3,
			runTool: async (_name: string, { path }: { path: string }) => {
				files.push(path);
				return { ok: true, text: '' };
			},
			takeMessage: ignore, takeNote: ignore, onText: ignore, onProgress: ignore, onStatus: ignore, onNotice: ignore, onUsage: ignore,
		}, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: ignore }) });
		return files;
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

test('several tool calls of a local server, whatever index it gives them', async () => {
	const call = (id: string, index?: number, text = JSON.stringify({ path: id })) => ({ index, id, type: 'function', function: { name: 'read_file', arguments: text } });
	assert.deepStrictEqual({
		numbered: await filesRead([call('a', 0), call('b', 1)]),
		sameIndex: await filesRead([call('a', 0), call('b', 0)]),
		noIndex: await filesRead([call('a'), call('b')]),
		allInEachPiece: await filesRead([call('a', 0, '{"path":'), call('a', 0, '"a"}')]),
		broken: await filesRead([call('a', 0, '{"path": "a'), call('b', 1, ''), call('c', 2)]),
	}, { numbered: ['a', 'b'], sameIndex: ['a', 'b'], noIndex: ['a', 'b'], allInEachPiece: ['a'], broken: ['c'] });
});

test('a text that was cut in the middle of a character is sent without the half', async () => {
	const bodies: string[] = [];
	const server = http.createServer((request, response) => {
		let body = '';
		request.on('data', data => body += data).on('end', () => {
			bodies.push(body);
			response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
		});
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	try {
		const user = ['\u{1f680}'.slice(1), ' "\\ud83d" \u{1f680}\n', '\u{1f680}'.slice(0, 1)].join('');
		await complete({ provider: 'local', model: 'mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }, '', user, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) });
		assert.deepStrictEqual(bodies.map(body => [JSON.parse(body).messages[1].content, /[^\\]\\ud/.test(body)]), [['\ufffd "\\ud83d" \u{1f680}\n\ufffd', false]]);
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

test('the thoughts that a local model writes in front of its answer', () => {
	const inPieces = (answer: string, size: number) => {
		const filter = new ThoughtFilter();
		const pieces = Array.from({ length: Math.ceil(answer.length / size) }, (_, index) => filter.push(answer.slice(index * size, (index + 1) * size)));
		return pieces.join('') + filter.finish();
	};
	const parser = 'def answer(text):\n    return text.split("</think>")[-1]  # after <think>\n';
	const answers = { thoughts: '<think>\nIt is 1.\n</think>\n\n    x = 1\n', none: '\n<think>\n\n</think>\n\nx = 1\n', parser, similar: '<th>a</th>', short: '<thi', unfinished: '<think>\nIt is' };
	const expected = { thoughts: '    x = 1\n', none: 'x = 1\n', parser, similar: '<th>a</th>', short: '<thi', unfinished: '' };
	const all = (change: (answer: string) => string) => Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, change(answer)]));
	assert.deepStrictEqual([all(withoutThoughts), all(answer => inPieces(answer, 1)), all(answer => inPieces(answer, 9)), withoutThoughts('It is 1.\n</think>\n\nx = 1\n')], [expected, expected, expected, 'x = 1\n']);
});

test('what the user is told when a local server fails', async () => {
	const told = async (answer: (response: http.ServerResponse) => void, provider: 'local' | 'connector' = 'local') => {
		const server = http.createServer((request, response) => request.resume().on('end', () => answer(response)));
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		const ignore = () => undefined;
		try {
			await agentLoop({
				pick: { provider, key: 'k', model: 'mock', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` },
				system: '', workspace: '', turns: [{ role: 'user', content: 'Hello.' }], tools: () => [], maxRounds: 3, runTool: ignore,
				takeMessage: ignore, takeNote: ignore, onText: ignore, onProgress: ignore, onStatus: ignore, onNotice: ignore, onUsage: ignore,
			}, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: ignore }) });
			return undefined;
		} catch (error) {
			return describeProblem(error, provider);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	};
	const problems = [
		await told(response => response.writeHead(200, { 'content-type': 'text/html' }).end('<html>Log in</html>')),
		await told(response => {
			response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: {"choices":[{"index":0,"delta":{"content":"Half"}}]}\n\n');
			setTimeout(() => response.destroy(), 20);
		}),
		await told(response => response.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false' }).end('{"error":{"message":"The quota is used up.","code":"insufficient_quota"}}')),
		await told(response => response.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false' }).end('{"error":{"message":"The limit resets at 3pm."}}'), 'connector'),
	];
	assert.deepStrictEqual(problems, [
		{ kind: 'other', message: 'The model returned no answer.' },
		{ kind: 'unreachable', message: 'No local model server answers. Check that it is running.' },
		{ kind: 'other', message: '429 The quota is used up.' },
		{ kind: 'other', message: 'Connector allows no more requests at the moment: The limit resets at 3pm.' },
	]);
});
