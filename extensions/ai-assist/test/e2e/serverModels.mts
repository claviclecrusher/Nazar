/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// End-to-end test of the models that run where AI Assist runs: the tab that lists and downloads them, the model menu,
// and a conversation with tools, used with clicks, on a folder of this computer or on one of a real SSH server. Ollama
// is the stand-in of ollamaMock.mjs, at its usual port 11434, and another server that of mock.mjs.
//
//   node extensions/ai-assist/test/e2e/serverModels.mts --app <editor executable> --out <empty folder for logs and screenshots>
//       [--server <server .tar.gz> --port <SSH port on 127.0.0.1> --user <user> --key <private key>]
//
// With an SSH server the test writes ~/models-e2e there, and the server has to reach 127.0.0.1 of this computer.
// Playwright has to be resolvable (NODE_PATH works).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Frame } from 'playwright-core';
import { Editor, Relay } from '../../../open-remote-ssh/test/e2e/editor.mts';
import { startMockServer } from './mock.mjs';
import { startOllamaMock } from './ollamaMock.mjs';
import { chatOf, check, projectFolder, runCommand, sshSettings, sshTo } from './shared.mts';

const { values: options } = parseArgs({
	options: {
		app: { type: 'string' },
		out: { type: 'string' },
		server: { type: 'string' },
		port: { type: 'string' },
		user: { type: 'string' },
		key: { type: 'string' },
	}
});
const out = path.resolve(options.out!);
fs.mkdirSync(out, { recursive: true });
const isRemote = !!options.server;
const root = isRemote ? `/home/${options.user}/models-e2e/trainer` : path.join(out, 'trainer').replace(/\\/g, '/');

const before = 'def area(radius):\n    return 3 * radius ** 2\n';
const after = before.replace('3 *', '3.14159 *');
const muse = 'muse-glimmer-1.5:30b';
const startOllama = (models = {}) => startOllamaMock({
	port: 11434, models, pullPause: 150,
	script: [
		[{ wait: 1000 }, { thinking: 'Pi is not 3.' }, { tool: 'read_file', input: { path: 'area.py' } }],
		[{ tool: 'propose_edit', input: { path: 'area.py', find: '3 * radius', replace: '3.14159 * radius', reason: 'Pi is not 3.' } }],
		[{ text: 'The area now uses pi.' }],
	],
});
let ollama = await startOllama();
const other = await startMockServer({ claude: {}, openai: [[{ text: 'Answer of the other server.' }]] });

const settings: Record<string, unknown> = { 'git.openRepositoryInParentFolders': 'never' };
let folder = pathToFileURL(root).toString();
const ssh = isRemote ? sshTo(options, out) : undefined;
if (ssh) {
	const relay = new Relay(Number(options.port));
	await relay.start();
	Object.assign(settings, await sshSettings('models-host', 'models', { ...options, port: String(relay.port) }, options.server!, out));
	folder = `vscode-remote://ssh-remote+models-host${encodeURI(root)}`;
	// The other tests give this user a key for Claude, and here there is to be none.
	ssh(`sed -i '/ANTHROPIC_/d' ~/.profile`);
	ssh(`pkill -u "$(id -u)" -f '[.]ssh-e2e/models/' ; rm -rf ~/models-e2e; mkdir -p '${root}'`);
}
const project = projectFolder(root, ssh);
project.write('area.py', before);

const editor = await Editor.open('models', { app: options.app!, out, folder, settings });
const { page } = editor;
page.setDefaultTimeout(30_000);
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: path.join(out, `${String(++pictures).padStart(2, '0')}-${name}.png`) });
const name = isRemote ? 'Models on the Server' : 'Local Models';

async function tab(): Promise<Frame> {
	for (const frame of page.frames()) {
		if (await frame.locator('#servers').count().catch(() => 0)) {
			return frame;
		}
	}
	throw new Error('The tab is not there');
}
const shows = (what: string, text: RegExp) => editor.until(what, async () => text.test(await (await tab()).locator('#servers').innerText()));
const press = async (button: string | RegExp, index = 0) => (await tab()).getByRole('button', { name: button }).nth(index).click();
const menu = async () => (await chatOf(page)).locator('.select.model select');
const asked = () => ollama.requests.filter(({ path }) => path === '/api/chat').map(({ body }) => body);

async function send(text: string): Promise<void> {
	const field = (await chatOf(page)).locator('.composer textarea');
	await field.fill(text);
	await field.press('Enter');
}
const answers = (text: string) => editor.until(`answer: ${text}`, async () => (await (await chatOf(page)).locator('.messages').innerText()).includes(text));

const steps: Record<string, () => Promise<void>> = {
	async 'the servers that are there'() {
		await editor.until('the editor', async () => page.locator('.explorer-folders-view .monaco-list-row').first().isVisible(), 150_000);
		await runCommand(page, 'AI Assist: Open Chat');
		await editor.until('chat panel', async () => !!await chatOf(page));
		await editor.until('without a key the panel offers the models that need none', async () => (await chatOf(page)).locator('.empty button', { hasText: name }).isVisible());
		await picture('no-key');
		await (await menu()).selectOption({ label: `${name}…` });
		await shows('Ollama, found by itself', /Ollama · 0\.40\.26[^]*It has no models yet/);
		check(await (await menu()).inputValue() === 'manage', false, 'the entry of the menu is no model');
		await picture('found');
	},
	async 'download'() {
		await press(/^Download \(Muse/);
		await shows('how far the download is', /Muse Glimmer 1\.5: \d+(\.\d)? GB of 19 GB/);
		await picture('downloading');
		await press('Cancel');
		await shows('the download was stopped', /was stopped/);
		await press(/^Download \(Muse/);
		await shows('the model is there', /muse-glimmer-1\.5:30b\s+30\.5B · Q4_K · 19 GB on the disk/);
		check(ollama.requests.some(({ path }) => path === '/api/chat' || path === '/api/generate'), false, 'nothing was asked and no model loaded until now');
		await press(`Use in Chat (${muse})`);
		await editor.until('the chat uses it', async () => await (await menu()).inputValue() === `local:${muse}`);
		check(await (await menu()).locator('option:checked').innerText(), `${isRemote ? 'Server' : 'Local'} · ${muse}`, 'its name in the menu');
		await picture('ready');
	},
	async 'a change by the model'() {
		await send('Is the area right?');
		await editor.until('told that the model is being loaded', async () => /Loading the model into memory/.test(await (await chatOf(page)).locator('body').innerText()));
		await picture('loading');
		await answers('The area now uses pi.');
		check(project.read('area.py'), after, 'the change is on the disk');
		await editor.until('and waits for the word of the user', async () => await (await chatOf(page)).locator('body').innerText().then(text => /area\.py/.test(text) && /Accept All/i.test(text)));
		check(asked().map(({ keep_alive, truncate, options }) => [keep_alive, truncate, options.num_ctx]), Array(3).fill(['15m', false, 64_000]), 'how long it stays and how much it sees');
		await picture('answered');
	},
	async 'out of memory'() {
		await runCommand(page, 'AI Assist: Models on the Server');
		await shows('the model is in memory, and until when', /In the memory of the GPU: 24 GB · sees 64,000 tokens · unloads in 15 min/);
		await picture('in-memory');
		await press(`Unload Now (${muse})`);
		await editor.until('it is out of memory', async () => !ollama.loaded.size && !/In the memory/.test(await (await tab()).locator('#servers').innerText()));
	},
	async 'another server'() {
		await press('Add Address');
		const input = page.locator('.quick-input-widget input');
		await input.first().fill(other.url);
		await input.first().press('Enter');
		await page.locator('.quick-input-widget input[type=password]').fill('key-of-the-other');
		await page.keyboard.press('Enter');
		await shows('the other server', /Model server[^]*mock-local/);
		await press('Use in Chat (mock-local)');
		await editor.until('the chat uses it', async () => await (await menu()).inputValue() === `local@${other.url}/v1:mock-local`);
		await send('And you?');
		await answers('Answer of the other server.');
		const log = await (await fetch(`${other.url}/log/openai`)).json() as { apiKey: string }[];
		check(log.map(({ apiKey }) => apiKey), ['key-of-the-other'], 'with its key');
		await picture('another-server');
		await press('Remove Address');
		await editor.until('the address is gone', async () => !/mock-local/.test(await (await tab()).locator('#servers').innerText()));
		await editor.until('and the chat is back at the model that is left', async () => await (await menu()).inputValue() === `local:${muse}`);
	},
	async 'the server is down'() {
		await ollama.close();
		await send('Still there?');
		await answers('No local model server answers');
		await (await chatOf(page)).locator('.messages button', { hasText: name }).last().click();
		await press('Look Again');
		await editor.until('it is not there any more', async () => !/localhost:11434/.test(await (await tab()).locator('#servers').innerText()));
		await picture('down');
		ollama = await startOllama({ [muse]: { size: 19e9, capabilities: ['completion', 'tools'] } });
		await press('Look Again');
		await shows('it is back', /muse-glimmer/);
	},
	async 'delete'() {
		await press(`Delete… (${muse})`);
		await page.locator('.monaco-dialog-box .monaco-button', { hasText: 'Delete' }).click();
		await shows('the model is gone', /It has no models yet/);
		check(ollama.requests.filter(({ path }) => path === '/api/delete').map(({ body }) => body), [{ model: muse }], 'Ollama deleted it');
	},
};

let failed = false;
for (const [name, step] of Object.entries(steps)) {
	console.log(name);
	try {
		await step();
	} catch (error) {
		failed = true;
		console.error(error);
		await picture('failed').catch(() => undefined);
		break;
	}
}
await editor.close(failed);
console.log(failed ? 'failed' : 'passed');
process.exit(failed ? 1 : 0);
