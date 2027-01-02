/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run after compiling the extension: `node --test test/*.test.*`.
import assert from 'node:assert';
import Module, { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const configured: Record<string, unknown> = { 'claude.models': ['claude-opus-5-6'], 'summary.model': 'local:small' };
const loader = Module as unknown as { _load(request: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === 'vscode' ? { env: {}, l10n: { t: (text: string) => text }, workspace: { getConfiguration: () => ({ get: (key: string, otherwise: unknown) => configured[key] ?? otherwise, inspect: () => undefined }) } } : load(request, ...rest);
const { Settings } = require('../out/settings.js');
const { ownBaseUrl } = require('../out/ownOllama.js');

test('the code does not go to another connection when the chosen model is gone', async () => {
	const chosen = async (remembered: string | undefined, listModels: () => Promise<{ id: string }[]>) => {
		const context = {
			globalState: { get: (key: string, otherwise: unknown) => key === 'aiAssist.model.chat' ? remembered ?? otherwise : otherwise, update: async () => { } },
			secrets: { get: async (key: string) => key === 'aiAssist.key.connector' ? 'key' : undefined },
		};
		const settings = new Settings(context, async () => [{ id: 'connector-opus' }], async () => false, async (addresses: { baseUrl: string }[]) => [{ ...addresses[0], kind: 'ollama', models: await listModels().catch(() => []) }]);
		return [await settings.current('chat'), (await settings.resolveSummaryModel().catch(() => undefined))?.id];
	};
	const isDown = () => Promise.reject(new Error('down'));
	assert.deepStrictEqual({
		there: await chosen('local:qwen', async () => [{ id: 'other' }, { id: 'qwen' }, { id: 'small' }]),
		gone: await chosen('local:qwen', async () => [{ id: 'other' }]),
		noModels: await chosen('local:qwen', async () => []),
		down: await chosen('local:qwen', isDown),
		connector: await chosen('connector:connector-sonnet', isDown),
		nothingChosen: await chosen(undefined, isDown),
	}, {
		there: ['local:qwen', 'local:small'],
		gone: ['local:other', undefined],
		noModels: ['local:qwen', 'local:small'],
		down: ['local:qwen', 'local:small'],
		connector: ['connector:connector-opus', 'local:small'],
		nothingChosen: ['claude:claude-opus-5-6', 'local:small'],
	});
});

test('a key only goes to the server that it was entered for, and a model keeps its server', async () => {
	const keys: Record<string, string> = { 'aiAssist.key.local': 'first', 'aiAssist.key.local@10.0.0.2:8000': 'second' };
	configured['local.servers'] = ['http://10.0.0.2:8000'];
	let remembered: string | undefined;
	let tried: unknown;
	const context = { globalState: { get: (key: string, otherwise: unknown) => key === 'aiAssist.model.chat' ? remembered ?? otherwise : otherwise, update: async () => { } }, secrets: { get: async (key: string) => keys[key] } };
	const at = (baseUrl: string, kind: string, ...models: string[]) => ({ baseUrl, kind, models: models.map(id => ({ id })) });
	let servers = [at('http://localhost:11434/v1', 'ollama', 'qwen', 'muse'), at('http://10.0.0.2:8000/v1', 'vllm', 'qwen'), at('http://127.0.0.1:8080/v1', 'llamacpp', 'gguf')];
	const settings = new Settings(context, async () => [], async () => false, async (addresses: { baseUrl: string; key?: string }[]) => {
		tried = addresses.map(({ baseUrl, key }) => [baseUrl, key]);
		return servers;
	});
	const local = (await settings.choices()).filter(({ provider }: { provider: string }) => provider === 'local');
	assert.deepStrictEqual(tried, [['http://localhost:11434/v1', 'first'], ['http://10.0.0.2:8000/v1', 'second'], ['http://127.0.0.1:8000/v1', undefined], ['http://127.0.0.1:8080/v1', undefined], ['http://127.0.0.1:1234/v1', undefined]]);
	assert.deepStrictEqual(local.map(({ id, label }: { id: string; label: string }) => [id, label]), [
		['local:qwen', 'Local · qwen (Ollama, localhost:11434)'], ['local:muse', 'Local · muse'],
		['local@http://10.0.0.2:8000/v1:qwen', 'Local · qwen (vLLM, 10.0.0.2:8000)'], ['local@http://127.0.0.1:8080/v1:gguf', 'Local · gguf'],
	]);
	const resolved = async (id: string) => {
		remembered = id;
		const { model, baseUrl, key, kind } = await settings.resolve('chat');
		return [model, baseUrl, key, kind];
	};
	assert.deepStrictEqual([await resolved('local:qwen'), await resolved('local@http://10.0.0.2:8000/v1:qwen'), await resolved('local@http://127.0.0.1:8080/v1:gguf'), await resolved('local@http://127.0.0.1:8080/v1:old')], [
		['qwen', 'http://localhost:11434/v1', 'first', 'ollama'], ['qwen', 'http://10.0.0.2:8000/v1', 'second', 'vllm'], ['gguf', 'http://127.0.0.1:8080/v1', undefined, 'llamacpp'], ['gguf', 'http://127.0.0.1:8080/v1', undefined, 'llamacpp'],
	]);
	// With all of them down, the chosen one stays at its address: no other provider gets the code.
	servers = [];
	settings.refresh();
	assert.deepStrictEqual(await resolved('local@http://10.0.0.2:8000/v1:qwen'), ['qwen', 'http://10.0.0.2:8000/v1', 'second', 'other']);
	// A model in the cloud of Ollama gets the code only when it was picked.
	servers = [{ ...at('http://localhost:11434/v1', 'ollama', 'big-cloud'), details: [{ name: 'big-cloud', isRemote: true }] }];
	settings.refresh();
	assert.deepStrictEqual([await resolved('local:qwen'), await resolved('local:big-cloud')], [
		['qwen', 'http://localhost:11434/v1', 'first', 'ollama'], ['big-cloud', 'http://localhost:11434/v1', 'first', 'ollama'],
	]);
	// The Ollama of Nazar is at another port on every server, and keeps its model there.
	servers = [at('http://127.0.0.1:8080/v1', 'llamacpp', 'gguf'), at(ownBaseUrl, 'ollama', 'muse')];
	settings.refresh();
	assert.deepStrictEqual([settings.localId(servers[1], 'muse'), await resolved('local@nazar:muse')], ['local@nazar:muse', ['muse', ownBaseUrl, undefined, 'ollama']]);
	// The chat shows a model that is gone: the next one gets the code only when the chat shows it, or when it was picked.
	servers = [at('http://localhost:11434/v1', 'ollama', 'muse')];
	settings.refresh();
	const asked = async (shown: string, picked: string) => {
		remembered = picked;
		return settings.resolveShown({ id: shown, label: shown }).then(({ model }: { model: string }) => model, () => 'nobody');
	};
	assert.deepStrictEqual([await asked('local:qwen', 'local:qwen'), await asked('local:muse', 'local:qwen'), await asked('local:qwen', 'local:muse')], ['nobody', 'muse', 'muse']);
	delete configured['local.servers'];
});
