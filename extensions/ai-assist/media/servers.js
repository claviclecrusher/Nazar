/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check

// The tab "Models on the Server". It shows what the extension sends and sends back which button was pressed.

(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const main = /** @type {HTMLElement} */ (document.getElementById('servers'));

	/** @typedef {{name: string, about: string, memory: string, isInUse: boolean, canChat: boolean, canUnload: boolean, canDelete: boolean}} Model */
	/** @typedef {{server: string, name: string, address: string, note: string, problem: string, canRemove: boolean, models: Model[]}} Server */
	/** @typedef {{state: string, text: string, part?: number, goesOn?: boolean}} Download */
	/** @typedef {{host: string, cards: string, servers: Server[], unloadAfter: number, contextLength: string, hasOllama: boolean, canInstall: boolean, recommended?: {name: string, size: string}, download?: Download}} State */

	/** @param {string} tag @param {string} className @param {(Node | string)[]} [children] */
	function el(tag, className, children) {
		const node = document.createElement(tag);
		node.className = className;
		node.append(...children ?? []);
		return node;
	}

	/** `id` tells the button apart from others, so that it has the focus again after the page was drawn anew.
	 * @param {string} text @param {object} message @param {string} [className] @param {string} [about] */
	function button(text, message, className = '', about) {
		const node = el('button', className, [text]);
		node.dataset.id = JSON.stringify(message);
		if (about) {
			node.setAttribute('aria-label', `${text} (${about})`);
		}
		node.addEventListener('click', () => vscode.postMessage(message));
		return node;
	}

	/** @param {Server} server @param {Model} model */
	function modelRow({ server }, { name, about, memory, isInUse, canChat, canUnload, canDelete }) {
		return el('div', 'model', [
			el('div', 'about', [
				el('div', 'name', [name, ...(isInUse ? [el('span', 'badge', ['in use in the chat'])] : [])]),
				...(about ? [el('div', 'note', [about])] : []),
				...(memory ? [el('div', 'note memory', [memory])] : []),
			]),
			el('div', 'actions', [
				...(canUnload ? [button('Unload Now', { type: 'unload', server, model: name }, '', name)] : []),
				...(isInUse || !canChat ? [] : [button('Use in Chat', { type: 'use', server, model: name }, '', name)]),
				...(canDelete ? [button('Delete…', { type: 'delete', server, model: name }, '', name)] : []),
			]),
		]);
	}

	/** @param {Server} server */
	function serverCard(server) {
		return el('section', 'server', [
			el('div', 'head', [
				el('div', 'about', [
					el('h2', '', [server.name]),
					el('div', 'note', [server.address]),
				]),
				...(server.canRemove ? [button('Remove Address', { type: 'removeServer', server: server.server }, '', server.address)] : []),
			]),
			...(server.problem ? [el('div', 'result failed', [server.problem])] : []),
			...server.models.map(model => modelRow(server, model)),
			...(server.models.length || server.problem ? [] : [el('div', 'model note', ['It has no models yet.'])]),
			...(server.note && server.models.length ? [el('div', 'model note', [server.note])] : []),
		]);
	}

	const download = el('div', 'download');
	download.setAttribute('role', 'status');

	/** @param {Download | undefined} state */
	function showDownload(state) {
		download.replaceChildren();
		if (!state) {
			return;
		}
		const isRunning = state.state === 'running';
		download.append(el('div', `result ${state.state === 'done' ? 'ok' : state.state}`, [state.text]));
		if (isRunning) {
			if (state.part !== undefined) {
				const bar = /** @type {HTMLProgressElement} */ (el('progress', ''));
				bar.setAttribute('aria-label', 'Download');
				bar.value = state.part;
				download.append(bar);
			}
			download.append(button('Cancel', { type: 'cancel' }), el('div', 'note whole', [`It stops when you close this window. ${state.goesOn ? 'The next download goes on from there.' : 'The next one starts again.'}`]));
		}
		for (const node of document.querySelectorAll('button.start')) {
			/** @type {HTMLButtonElement} */ (node).disabled = isRunning;
		}
	}

	/** @param {State} state */
	function render({ host, cards, servers, unloadAfter, contextLength, hasOllama, canInstall, recommended, download: current }) {
		const focused = /** @type {HTMLElement | null} */ (document.activeElement)?.dataset?.id;
		main.replaceChildren(
			el('h1', '', [host ? `Models on ${host}` : 'Local Models']),
			el('p', 'lead', [`Open models that run on ${host ? 'this server' : 'this computer'}. What you ask them does not leave it. Pick one here or in the model menu of the chat.`]),
			...(cards ? [el('div', 'note cards', [cards])] : []),
			...servers.map(serverCard),
			...(servers.length ? [] : [el('p', 'none', [`No model server was found on ${host ? 'this server' : 'this computer'}.`])]),
			el('section', 'server', [
				...(recommended ? [el('div', 'head', [
					el('div', 'about', [
						el('h2', '', [recommended.name]),
						el('div', 'note', [`30B, made for code and tools. ${recommended.size} to download; a GPU with 24 GB holds it.${hasOllama ? '' : ' Ollama, the program that runs it, is installed in your home folder first.'}`]),
					]),
					button('Download', { type: 'download' }, 'start primary', recommended.name),
				])] : []),
				download,
				el('div', 'model', [
					...(hasOllama || canInstall ? [button('Download Another Model…', { type: 'downloadOther' }, 'start')] : []),
					button('Add Address…', { type: 'addServer' }),
					button('Look Again', { type: 'refresh' }),
				]),
			]),
			...(hasOllama ? [el('p', 'note', [
				`${unloadAfter} ${unloadAfter === 1 ? 'minute' : 'minutes'} after the last question Ollama takes the model and what it remembers of the conversation out of memory. `,
				button('Change…', { type: 'changeTime' }, 'link', 'how long models stay in memory'),
			]), el('p', 'note', [
				contextLength === '0' ? 'How much of a conversation a model sees is up to Ollama. ' : `A model sees up to ${contextLength} tokens of a conversation. More needs more memory. `,
				button('Change…', { type: 'changeLength' }, 'link', 'how much a model sees'),
			])] : []),
		);
		showDownload(current);
		if (focused) {
			/** @type {HTMLElement | undefined} */ ([...document.querySelectorAll('button')].find(node => node.dataset.id === focused))?.focus();
		}
	}

	let last = '';
	window.addEventListener('message', ({ data }) => {
		if (data.type === 'download') {
			showDownload(data.download);
		} else if (data.type === 'state') {
			// Drawn only when something is different: a click in progress would be lost.
			const { type: _, ...state } = data;
			const text = JSON.stringify(state);
			if (text !== last) {
				last = text;
				render(state);
			}
		}
	});
	main.append(el('p', 'note', ['Looking for model servers…']));
	vscode.postMessage({ type: 'ready' });
}());
