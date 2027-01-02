/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// @ts-check

// The chat panel. It shows what the extension sends (state, streamed text, status) and sends
// back what the user does. It keeps no conversation of its own.

(function () {
	// @ts-ignore
	const vscode = acquireVsCodeApi();
	const app = /** @type {HTMLElement} */ (document.getElementById('app'));

	/** @type {{history: any[], live?: any, queue: string[], references: any[], activeFile?: string, useActiveFile: boolean, models: {id: string, label: string}[], model?: string, missingKey?: string, onServer: boolean, runsOn?: string, project?: string, namedProjects?: string[], mode: string, busy: boolean, pending: {uri: string, path: string, isNew: boolean, isDeleted: boolean, linesAdded: number, linesRemoved: number}[], background: {id: number, command: string, folder: string, node?: string, state: string, exitCode?: number, elapsed: number}[], hasFolder: boolean, autoSummaries: boolean}} */
	let state = { history: [], queue: [], references: [], useActiveFile: true, models: [], onServer: false, mode: 'edit', busy: false, pending: [], background: [], hasFolder: true, autoSummaries: false };
	/** Size of the conversation in the last request. */
	let tokens = 0;

	const modifier = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+';
	/** @type {Record<string, string>} */
	const providerNames = { claude: 'Claude', openai: 'OpenAI', local: 'Local', connector: 'Connector' };
	/** @type {Record<string, string>} */
	const modeNames = { ask: 'Ask', plan: 'Plan', edit: 'Edit', run: 'Run', auto: 'Auto' };
	/** @type {Record<string, string>} */
	const modeHelp = {
		ask: 'Ask: answers questions and highlights the related places. Changes and runs nothing.',
		plan: 'Plan: checks your request against the code, lets you decide what is open, and saves the plan. Changes and runs nothing.',
		edit: 'Edit: proposes changes, which you accept or reject. Runs nothing.',
		run: 'Run: runs what you ask for; you approve each command. Writes only temporary files, in .nazar/tmp.',
		auto: 'Auto: changes, runs and repeats until the task is done. Asks only before commands that could delete, overwrite, end, publish or upload something.',
	};

	/**
	 * @param {string} tag
	 * @param {Record<string, string>} [attributes]
	 * @param {(Node | string)[]} [children]
	 */
	function el(tag, attributes, children) {
		const node = document.createElement(tag);
		for (const [name, value] of Object.entries(attributes ?? {})) {
			node.setAttribute(name, value);
		}
		for (const child of children ?? []) {
			node.append(child);
		}
		return node;
	}

	/** Shapes of the icons, drawn on a 16 by 16 grid. */
	const icons = {
		send: 'M8 13V3.5M3.8 7.7 8 3.5l4.2 4.2',
		stop: 'M4.5 4.5h7v7h-7z',
		accept: 'm3.5 8.5 3 3 6-7',
		reject: 'm4 4 8 8M12 4l-8 8',
		sparkle: 'M8 2.5 9.4 6.6 13.5 8 9.4 9.4 8 13.5 6.6 9.4 2.5 8l4.1-1.4z',
	};

	/** @param {keyof typeof icons} name */
	function icon(name) {
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('class', `icon ${name}`);
		svg.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		path.setAttribute('d', icons[name]);
		svg.append(path);
		return svg;
	}

	// ------------------------------------------------------------------ markdown ---

	/**
	 * A formula within a line: $$…$$, \[…\], \(…\) or $…$. A single $ is often a price or a variable of the shell, so there is no
	 * space inside next to it, and no letter or digit outside.
	 */
	const formula = /\$\$(?:\\[^]|[^$\\])+\$\$|\\\[[^]+?\\\]|\\\([^]+?\\\)|(?<![\w$\\])\$(?![\s$])(?:\\[^]|[^$\\])+(?<!\s)\$(?![\w$])/;

	/** Formulas that were drawn. An answer is drawn again with each piece of it that arrives. @type {Map<string, Node>} */
	const drawn = new Map();

	/** Draws a formula, given with its delimiters. What is not one stays as it is. @param {string} source */
	function math(source) {
		const known = drawn.get(source);
		if (known) {
			return known.cloneNode(true);
		}
		const isDisplayed = /^(?:\$\$|\\\[)/.test(source);
		const length = source.startsWith('$') && !isDisplayed ? 1 : 2;
		/** @type {Node} */
		let node = el('span', { class: isDisplayed ? 'math display' : 'math', 'data-source': source });
		try {
			// @ts-ignore
			window.renderMath(source.slice(length, -length).trim(), node, isDisplayed);
		} catch {
			node = document.createTextNode(source);
		}
		if (drawn.size > 1000) {
			drawn.clear();
		}
		drawn.set(source, node);
		return node.cloneNode(true);
	}

	// What is copied has the LaTeX source of each formula, not the characters it is drawn with.
	document.addEventListener('copy', event => {
		const selection = document.getSelection();
		if (!event.clipboardData || !selection?.rangeCount || selection.isCollapsed) {
			return;
		}
		const range = selection.getRangeAt(0).cloneRange();
		/** @param {Node} node */
		const around = node => (node instanceof Element ? node : node.parentElement)?.closest('.math');
		const [first, last] = [around(range.startContainer), around(range.endContainer)];
		if (first) {
			range.setStartBefore(first);
		}
		if (last) {
			range.setEndAfter(last);
		}
		const copied = el('div', { class: 'markdown copied' });
		copied.append(range.cloneContents());
		const formulas = copied.querySelectorAll('.math');
		if (!formulas.length) {
			return;
		}
		formulas.forEach(node => node.replaceWith(el('span', { class: node.classList.contains('display') ? 'source display' : 'source' }, [node.getAttribute('data-source') ?? ''])));
		copied.querySelectorAll('button').forEach(button => button.classList.contains('file') ? button.replaceWith(button.textContent ?? '') : button.remove());
		// The line breaks between paragraphs come from the layout.
		document.body.append(copied);
		event.clipboardData.setData('text/plain', copied.innerText.trimEnd());
		event.clipboardData.setData('text/html', copied.innerHTML);
		copied.remove();
		event.preventDefault();
	});

	/** What a * in it is not for bold or italics: `code`, ``code with a ` ``, a character after a backslash, and formulas. */
	const literal = new RegExp(`(?<!\`)(?<ticks>\`+)(?!\`)[^\\n]*?[^\`\\n]\\k<ticks>(?!\`)|\\\\[$*_\`~#|<>]|${formula.source}`, 'g');

	/** What `literal` found, as it reads. @param {string} found */
	const plain = found => /^\\[^([]$/.test(found) ? found[1] : found;

	/** The path of a link, where a space or a Korean letter can be written as in an address. @param {string} path */
	function decoded(path) {
		try {
			return decodeURIComponent(path);
		} catch {
			// A % that is part of the name.
			return path;
		}
	}

	/** @param {string} text @param {string[]} [literals] those that `text` has a number for */
	function inline(text, literals = []) {
		const out = document.createDocumentFragment();
		text = text.replace(literal, found => `\ue000${literals.push(found) - 1}\ue001`);
		// **bold**, *italic*, [text](url), and the number of a literal
		const pattern = /(\*\*(?!\s)(?:[^*\n]|\*(?!\*)|\*(?=\*\*(?!\*)))+(?<!\s)\*\*(?!\*))|(\*(?![\s*])(?:[^*\n]|\*\*[^*\n]+\*\*)+(?<!\s)\*(?!\*))|(\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))+\))|\ue000(\d+)\ue001/g;
		let last = 0;
		for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
			out.append(text.slice(last, match.index));
			const token = match[0];
			const found = match[4] && literals[Number(match[4])];
			if (match[1]) {
				out.append(el('strong', {}, [inline(token.slice(2, -2), literals)]));
			} else if (match[2]) {
				out.append(el('em', {}, [inline(token.slice(1, -1), literals)]));
			} else if (found?.startsWith('`')) {
				// More than one ` at each end is for a ` in the code, with a space where it is next to them.
				const body = found.replace(/^`+|`+$/g, '').replace(/^ (?=`)|(?<=`) $/g, '');
				const code = el('code', {}, [body]);
				const place = body.match(/^([\p{L}\p{M}\p{N}_./\\@-]+\.\w+)(?::(\d+)(?:-(\d+))?)?$/u);
				if (place) {
					code.classList.add('link');
					code.addEventListener('click', () => vscode.postMessage({ type: 'open', path: place[1], line: place[2] ? Number(place[2]) : undefined, endLine: place[3] ? Number(place[3]) : undefined }));
				}
				out.append(code);
			} else if (match[4]) {
				out.append(found === undefined ? token : plain(found) !== found ? plain(found) : math(found));
			} else {
				const parts = /** @type {RegExpMatchArray} */ (token.match(/^\[([^\]]+)\]\((.+)\)$/));
				// A label and an address are shown as they were written.
				const [name, target] = parts.slice(1).map(part => part.replace(/\ue000(\d+)\ue001/g, (found, index) => plain(literals[Number(index)] ?? found)));
				const label = name.replace(/^`(.+)`$/, '$1');
				// A file of the project: path, path:12-14 or path#L12-L14
				const place = target.match(/^(?!#|[a-z][a-z+.-]+:(?!\d))([^#?]+?)(?:(?::|#L)(\d+)(?:-L?(\d+))?)?$/i);
				if (/^https?:\/\//.test(target)) {
					out.append(el('a', { href: target, title: target }, [label]));
				} else if (place) {
					out.append(fileLink(decoded(place[1]), place[2] ? Number(place[2]) : undefined, place[3] ? Number(place[3]) : undefined, label));
				} else {
					out.append(label);
				}
			}
			last = match.index + token.length;
		}
		out.append(text.slice(last));
		return out;
	}

	/** A button that sends `message` to the extension. @param {object} message @param {Record<string, string>} attributes @param {(Node | string)[]} children */
	function messageButton(message, attributes, children) {
		const button = el('button', attributes, children);
		button.addEventListener('click', () => vscode.postMessage(message));
		return button;
	}

	/** @param {string} label @param {object} message @param {string} [kind] */
	function actionButton(label, message, kind) {
		return messageButton(message, kind ? { class: kind } : {}, [label]);
	}

	/** @param {string} text @param {string} language */
	function codeBlock(text, language) {
		/** @param {string} label @param {string} title @param {string} type */
		const action = (label, title, type) => {
			const button = el('button', { class: 'small', title }, [label]);
			button.addEventListener('click', () => {
				vscode.postMessage({ type, text });
				if (type === 'copy') {
					button.textContent = 'Copied';
					setTimeout(() => button.textContent = label, 1200);
				}
			});
			return button;
		};
		return el('div', { class: 'code' }, [
			el('div', { class: 'code-header' }, [
				el('span', {}, [language]),
				action('Copy', 'Copy the code', 'copy'),
				action('Insert', 'Insert the code at the cursor in the editor', 'insert'),
			]),
			el('pre', {}, [el('code', {}, [text])]),
		]);
	}

	/** The cells of a table row. A | in code, in a formula or after a backslash does not separate. @param {string} line */
	function cells(line) {
		const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
		return (inner.match(new RegExp(`(?:\`[^\`]*\`|${formula.source}|\\\\.|[^|])+|(?<=^|\\|)(?=\\||$)`, 'g')) ?? []).map(cell => cell.trim().replace(/\\\|/g, '|'));
	}

	/** @param {string} source */
	function markdown(source) {
		const root = el('div', { class: 'markdown' });
		const lines = source.replace(/\r\n/g, '\n').split('\n');
		/** @type {string[]} */
		let paragraph = [];
		/** The open lists, the innermost last. @type {{indent: number, node: HTMLElement}[]} */
		let lists = [];
		const flush = () => {
			if (paragraph.length) {
				root.append(el('p', {}, [inline(paragraph.join('\n'))]));
				paragraph = [];
			}
		};
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const fence = line.match(/^(\s*)(```+|~~~+)\s*([\w+#.-]*)[^`]*$/);
			if (fence) {
				flush();
				const body = [];
				const end = new RegExp(`^\\s*${fence[2]}\\s*$`);
				for (i++; i < lines.length && !end.test(lines[i]); i++) {
					// Inside a list the code is indented with it.
					body.push(lines[i].startsWith(fence[1]) ? lines[i].slice(fence[1].length) : lines[i]);
				}
				const parent = fence[1] ? lists[lists.length - 1]?.node.lastElementChild : undefined;
				if (!parent) {
					lists = [];
				}
				(parent ?? root).append(codeBlock(body.join('\n'), fence[3]));
				continue;
			}
			const opening = line.match(/^(\s*)(\$\$|\\\[)/);
			if (opening) {
				const closing = opening[2] === '$$' ? '$$' : '\\]';
				const rest = lines.slice(i).join('\n').slice(opening[0].length);
				const end = rest.indexOf(closing);
				// Without an end it is not complete yet. An empty line is not part of a formula.
				if (end > 0 && !/\n\s*\n/.test(rest.slice(0, end))) {
					flush();
					const parent = opening[1] ? lists[lists.length - 1]?.node.lastElementChild : undefined;
					if (!parent) {
						lists = [];
					}
					(parent ?? root).append(math(opening[2] + rest.slice(0, end) + closing));
					i += rest.slice(0, end).split('\n').length - 1;
					const after = rest.slice(end + 2).split('\n')[0];
					if (after.trim()) {
						lines[i--] = (parent ? opening[1] : '') + after.trim();
					}
					continue;
				}
			}
			const heading = line.match(/^(#{1,6})\s+(.*)$/);
			if (heading) {
				flush();
				lists = [];
				root.append(el(`h${Math.min(6, heading[1].length + 2)}`, {}, [inline(heading[2])]));
				continue;
			}
			if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
				flush();
				lists = [];
				root.append(el('hr'));
				continue;
			}
			if (line.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
				flush();
				lists = [];
				const table = el('table', {}, [el('tr', {}, cells(line).map(cell => el('th', {}, [inline(cell)])))]);
				for (i += 2; i < lines.length && lines[i].includes('|'); i++) {
					table.append(el('tr', {}, cells(lines[i]).map(cell => el('td', {}, [inline(cell)]))));
				}
				i--;
				root.append(el('div', { class: 'table' }, [table]));
				continue;
			}
			const item = line.match(/^(\s*)(?:([-*•])|(\d+)[.)])\s+(.*)$/);
			if (item) {
				flush();
				const indent = item[1].replace(/\t/g, '    ').length;
				const tag = item[2] ? 'ul' : 'ol';
				while (lists.length && lists[lists.length - 1].indent > indent) {
					lists.pop();
				}
				let list = lists[lists.length - 1];
				if (!list || indent > list.indent + 1 || list.node.tagName.toLowerCase() !== tag) {
					if (list && indent <= list.indent + 1) {
						lists.pop();
					}
					const parent = lists[lists.length - 1]?.node.lastElementChild ?? root;
					list = { indent, node: el(tag, item[3] && item[3] !== '1' ? { start: item[3] } : {}) };
					parent.append(list.node);
					lists.push(list);
				}
				list.node.append(el('li', {}, [inline(item[4])]));
				continue;
			}
			if (!line.trim()) {
				flush();
				continue;
			}
			if (lists.length && /^\s+\S/.test(line)) {
				// Continuation of a list item.
				const around = lists[lists.length - 1].node.lastElementChild;
				if (!lines[i - 1].trim()) {
					around?.append(el('p', {}, [inline(line.trim())]));
				} else {
					(around?.lastChild instanceof HTMLParagraphElement ? around.lastChild : around)?.append(' ', inline(line.trim()));
				}
				continue;
			}
			lists = [];
			const quote = line.match(/^>\s?(.*)$/);
			if (quote) {
				flush();
				const quoted = [quote[1]];
				for (; /^>/.test(lines[i + 1] ?? ''); i++) {
					quoted.push(lines[i + 1].replace(/^>\s?/, ''));
				}
				root.append(el('blockquote', {}, [...markdown(quoted.join('\n')).childNodes]));
				continue;
			}
			paragraph.push(line);
		}
		flush();
		return root;
	}

	// -------------------------------------------------------------------- render ---

	/** @param {string} path @param {number} [line] @param {number} [endLine] @param {string} [label] instead of the path and the lines */
	function fileLink(path, line, endLine, label) {
		const place = line ? `${path}:${line}${endLine && endLine !== line ? `-${endLine}` : ''}` : path;
		// A long path breaks after a folder.
		return messageButton({ type: 'open', path, line, endLine }, { class: 'file', title: label ? `Open ${place}` : 'Open' }, (label ?? place).split(/(?<=\/)/).flatMap((part, index) => index ? [el('wbr', {}, []), part] : [part]));
	}

	/** What is attached, as a link where there is a file to open. @param {any} reference */
	function referenceLabel(reference) {
		switch (reference.kind) {
			case 'image': return el('img', { src: `data:${reference.image.mediaType};base64,${reference.image.data}`, alt: reference.path });
			case 'terminal': return el('span', { title: reference.text }, [`Terminal: ${reference.path}`]);
			case 'folder':
			case 'problems':
			case 'changes': return el('span', {}, [`@${reference.path}`]);
			default: return fileLink(reference.path, reference.startLine, reference.endLine);
		}
	}

	/** @param {string} state */
	function stepIcon(state) {
		return state === 'done' ? icon('accept') : state === 'failed' ? icon('reject') : state === 'waiting' ? '?' : state === 'running' ? '…' : '–';
	}

	/** What was written into the answer field of a question, which is drawn anew now and then. */
	const ownAnswers = new Map();

	/** An open point of a plan with its options, and after that with the answer. @param {any} step */
	function renderQuestion(step) {
		const { text, detail, options } = step.question;
		const node = el('div', { class: `step command choice ${step.state}` }, [el('div', { class: 'choice-text' }, [inline(text)])]);
		if (detail) {
			node.append(el('div', { class: 'choice-detail' }, [markdown(detail)]));
		}
		if (step.state !== 'waiting') {
			ownAnswers.delete(step.id);
			node.append(el('div', { class: 'choice-answer' }, step.answer === undefined ? ['Not answered'] : [icon('accept'), el('span', {}, [step.answer])]));
			return node;
		}
		/** @param {string} answer */
		const send = answer => vscode.postMessage({ type: 'answerQuestion', id: step.id, answer });
		const list = el('div', { class: 'choices', role: 'group', 'aria-label': text });
		for (const option of options) {
			const button = el('button', {}, [el('span', { class: 'choice-label' }, [option.label]), ...(option.detail ? [el('span', { class: 'choice-detail' }, [inline(option.detail)])] : [])]);
			button.addEventListener('click', () => send(option.label));
			list.append(button);
		}
		const own = /** @type {HTMLInputElement} */ (el('input', { type: 'text', placeholder: 'Or write your own answer', 'aria-label': 'Your own answer' }));
		own.value = ownAnswers.get(step.id) ?? '';
		own.addEventListener('input', () => ownAnswers.set(step.id, own.value));
		const submit = () => {
			if (own.value.trim()) {
				send(own.value);
			}
		};
		own.addEventListener('keydown', event => {
			if (event.key === 'Enter' && !event.isComposing) {
				submit();
			}
		});
		const button = el('button', { class: 'primary' }, ['Answer']);
		button.addEventListener('click', submit);
		node.append(list, el('div', { class: 'choice-own' }, [own, button]));
		return node;
	}

	/** @param {any} step */
	function renderStep(step) {
		if (step.question) {
			return renderQuestion(step);
		}
		const line = el('div', { class: 'step-line' }, [
			el('span', { class: 'state', role: 'img', 'aria-label': step.state }, [stepIcon(step.state)]),
			el('span', {}, [step.label]),
			...(step.path ? [fileLink(step.path, step.line)] : []),
			...(step.folder ? [el('span', { class: 'folder' }, [`in ${step.folder}`])] : []),
		]);
		const node = el('div', { class: `step ${step.state}` }, [line]);
		if (step.problem) {
			line.title = step.problem;
		}
		const asksForChange = step.kind === 'change' && step.state === 'waiting';
		const asksForMark = step.kind === 'important' && step.state === 'waiting';
		if (!step.command && !asksForChange && !asksForMark) {
			return node;
		}
		node.classList.add('command');
		if (asksForChange || asksForMark || step.state === 'waiting' && step.reason) {
			node.append(el('div', { class: 'reason' }, [step.reason]));
		}
		const text = asksForChange || asksForMark ? step.text : step.command;
		if (text) {
			node.append(el('pre', { class: 'command-line' }, [el('code', {}, [text])]));
		}
		if (step.state === 'waiting') {
			/** @param {string} label @param {string} answer @param {string} title @param {string} [kind] */
			const button = (label, answer, title, kind) => messageButton({ type: 'answerCommand', id: step.id, answer }, { title, class: kind ?? '' }, [label]);
			node.append(el('div', { class: 'question' }, step.kind === 'stop' ? [
				button('Stop It', 'run', 'End this command with everything it started', 'primary'),
				button('Let It Run', 'skip', 'The command goes on'),
			] : asksForChange ? [
				button('Allow', 'run', 'Make this one change; you can still reject it afterwards', 'primary'),
				button('Skip', 'skip', 'Do not change the file; the assistant goes on without it'),
			] : asksForMark ? [
				button('Mark', 'run', 'Mark this code as important; the structure view then always shows it', 'primary'),
				button('Skip', 'skip', 'Do not mark this place; the assistant goes on with the others'),
			] : [
				button('Run', 'run', step.kind === 'background' ? 'Start this command; it goes on until it ends or you stop it, also when the window is closed' : 'Run this command once', 'primary'),
				button('Always Run', 'always', 'Run exactly this command now, and from now on without asking, in this workspace'),
				button('Skip', 'skip', 'Do not run it; the assistant goes on without it'),
			]));
		}
		if (step.changes?.length || step.notes?.length) {
			const list = el('div', { class: 'command-changes' });
			if (step.changes?.length) {
				list.append(el('div', { class: 'folder' }, [step.changes.length === 1 ? '1 file changed while it ran and waits for your review' : `${step.changes.length} files changed while it ran and wait for your review`]));
			}
			for (const change of step.changes ?? []) {
				list.append(messageButton({ type: 'review', action: 'open', uri: change.uri }, { class: 'pending-file', title: `Go to the changes in ${change.path}` }, [
					el('span', { class: 'name' }, [change.path]),
					...(change.kind === 'changed' ? [] : [el('span', { class: change.kind === 'deleted' ? 'removed' : 'new' }, [change.kind === 'deleted' ? 'deleted' : 'new'])]),
				]));
			}
			for (const note of step.notes ?? []) {
				list.append(el('div', { class: 'reason' }, [note]));
			}
			node.append(list);
		}
		if (step.output?.trim()) {
			const output = el('pre', { class: 'output' }, [step.output.trimEnd()]);
			const details = /** @type {HTMLDetailsElement} */ (el('details', {}, [el('summary', {}, [step.problem ?? 'Output']), output]));
			details.open = step.state === 'running' || step.state === 'failed';
			details.addEventListener('toggle', () => output.scrollTop = output.scrollHeight);
			node.append(details);
			requestAnimationFrame(() => output.scrollTop = output.scrollHeight);
		} else if (step.problem && step.state !== 'skipped') {
			node.append(el('div', { class: 'folder' }, [step.problem]));
		}
		return node;
	}

	/** @param {any} part */
	function renderPart(part) {
		return part.kind === 'step' ? renderStep(part.step)
			: part.kind === 'progress' ? el('div', { class: 'progress' }, [inline(part.text.trim())])
				: markdown(part.text);
	}

	/** The parts of a finished answer. Lookups and edits in a row become one line that opens. Texts that are `drawn` already stay. @param {any[]} parts @param {{part: any, node: HTMLElement}[]} [drawn] */
	function renderParts(parts, drawn = []) {
		const texts = drawn.filter(({ part }) => part.kind === 'text');
		const out = [];
		/** @type {any[]} */
		let steps = [];
		const flush = () => {
			const nodes = steps.map(renderPart);
			if (nodes.length > 2) {
				const failed = steps.filter(part => part.step?.state === 'failed').length;
				const count = steps.filter(part => part.step).length;
				out.push(el('details', { class: 'steps' }, [el('summary', {}, [`${count} steps${failed ? `, ${failed} failed` : ''}`]), ...nodes]));
			} else {
				out.push(...nodes);
			}
			steps = [];
		};
		for (const part of parts) {
			if (part.kind !== 'step' && !part.text.trim()) {
				continue;
			}
			if (part.kind === 'text' || part.step?.command || part.step?.question) {
				flush();
				const node = renderPart(part);
				const before = part.kind === 'text' ? texts.shift() : undefined;
				if (before && part.text.startsWith(before.part.text)) {
					replaceChanged(before.node, node);
					out.push(before.node);
				} else {
					out.push(node);
				}
			} else {
				steps.push(part);
			}
		}
		flush();
		return out;
	}

	/** What the models where AI Assist runs are called. */
	const serverModelsName = () => state.onServer ? 'Models on the Server…' : 'Local Models…';
	const serverModels = (className = '') => actionButton(serverModelsName(), { type: 'command', command: 'aiAssist.manageServerModels' }, className);

	/** The button that leads out of a problem. @param {{kind: string, provider: string} | undefined} problem */
	function solution(problem) {
		switch (problem?.kind) {
			case 'noKey': return actionButton(`Add ${providerNames[problem.provider]} API Key…`, { type: 'setKey', provider: problem.provider }, 'primary');
			case 'badKey': return actionButton('Change API Key…', { type: 'setKey', provider: problem.provider }, 'primary');
			case 'noModel': return problem.provider === 'local' ? serverModels() : actionButton('Open Settings', { type: 'command', command: 'aiAssist.openSettings' });
			case 'unreachable': return problem.provider === 'connector' ? actionButton('Manage API Keys…', { type: 'command', command: 'aiAssist.manageApiKeys' })
				: problem.provider === 'local' ? serverModels()
				: state.onServer ? actionButton('Run on This Computer…', { type: 'choosePlace' }) : undefined;
		}
		return undefined;
	}

	/** @param {any} message @param {number} index @param {{part: any, node: HTMLElement}[]} [drawn] */
	function renderMessage(message, index, drawn) {
		const node = el('div', { class: `message ${message.role}` });
		if (message.role === 'user') {
			if (message.references?.length) {
				node.append(el('div', { class: 'chips' }, message.references.map((/** @type {any} */ reference) => el('span', { class: 'attached' }, [referenceLabel(reference)]))));
			}
			node.append(el('div', { class: 'text' }, [message.content]));
			if (message.rules?.length || message.globalRules) {
				node.append(el('div', { class: 'rules', title: 'The assistant follows these rules' }, [
					el('span', { class: 'label' }, ['Rules']),
					...(message.rules ?? []).map((/** @type {string} */ path) => fileLink(path)),
					...(message.globalRules ? [messageButton({ type: 'command', command: 'aiAssist.openGlobalRules' }, { class: 'file', title: 'Open the setting' }, ['Global rules'])] : []),
				]));
			}
			const meta = el('div', { class: 'meta' });
			if (message.mode && message.mode !== 'edit') {
				// Conversations from before have the modes Read and Search.
				meta.append(el('span', {}, [modeNames[message.mode] ?? modeNames.ask]));
			}
			if (message.id) {
				// Hidden while an answer is written.
				const restore = messageButton({ type: 'restore', index }, { class: 'small text', title: 'Put the files back to before this message and edit the message' }, ['↩ Go back here']);
				meta.append(restore);
			}
			node.append(meta);
			return node;
		}
		if (message.parts?.length) {
			node.append(...renderParts(message.parts, drawn));
		} else if (message.content) {
			node.append(markdown(message.content));
		}
		if (message.marks?.length) {
			const marks = el('div', { class: 'marks' });
			for (const mark of message.marks) {
				marks.append(el('div', { class: 'mark' }, [fileLink(mark.path, mark.startLine, mark.endLine), el('span', {}, [mark.note])]));
			}
			node.append(marks);
		}
		if (message.edited?.length) {
			const edited = el('div', { class: 'edited' }, [el('span', { class: 'label' }, ['Edited'])]);
			for (const path of message.edited) {
				edited.append(fileLink(path));
			}
			node.append(edited);
		}
		for (const notice of message.notices ?? []) {
			node.append(el('div', { class: 'notice' }, [notice]));
		}
		if (message.error) {
			node.append(el('div', { class: 'error' }, [message.error]));
		}
		if (message.unfinished && !state.busy && index === state.history.length - 1) {
			const fix = message.error ? solution(message.problem) : undefined;
			const goOn = messageButton({ type: 'continue' }, {}, [message.content || message.parts?.length ? 'Continue' : 'Try Again']);
			// Without a key, trying again only gives the same answer; with a new one it goes on by itself.
			const useless = message.problem?.kind === 'noKey' && state.missingKey === message.problem.provider;
			node.append(el('div', { class: 'question' }, [...(fix ? [fix] : []), ...(useless ? [] : [goOn])]));
		}
		if (message.model) {
			node.append(el('div', { class: 'meta' }, [state.models.find(model => model.id.endsWith(`:${message.model}`))?.label ?? message.model]));
		}
		return node;
	}

	const messages = el('div', { class: 'messages' });
	const live = el('div', { class: 'message assistant live' });
	const statusLine = el('div', { class: 'status' });
	const queueBar = el('div', { class: 'queue' });
	const pendingBar = el('div', { class: 'pending' });
	const backgroundBar = el('div', { class: 'pending background', role: 'group', 'aria-label': 'Background commands' });
	const chips = el('div', { class: 'chips' });
	const input = /** @type {HTMLTextAreaElement} */ (el('textarea', { rows: '2', placeholder: 'Ask about the project, or ask for a change. @ adds files.' }));
	const suggestionList = el('div', { class: 'suggestions', role: 'listbox' });
	suggestionList.hidden = true;
	const manageModels = 'manage';
	const modelSelect = /** @type {HTMLSelectElement} */ (el('select', { title: 'Model' }));
	const modeSelect = /** @type {HTMLSelectElement} */ (el('select', { title: 'Mode' }, [
		...Object.entries(modeNames).map(([mode, name]) => el('option', { value: mode, title: modeHelp[mode] }, [name])),
	]));
	const sendButton = /** @type {HTMLButtonElement} */ (el('button', { class: 'send' }));
	const usage = el('span', { class: 'usage' });
	const runsOn = messageButton({ type: 'chooseRunLocation' }, { class: 'runs-on', title: 'Commands run here. Click to choose another place.' }, []);
	const project = messageButton({ type: 'chooseProject' }, { class: 'runs-on project' }, []);
	const summaryBar = el('div', { class: 'summaries', role: 'group', 'aria-label': 'Code summaries' });

	app.append(
		messages,
		backgroundBar,
		pendingBar,
		queueBar,
		el('div', { class: 'composer' }, [
			suggestionList,
			el('div', { class: 'input-box' }, [
				project,
				chips,
				input,
				runsOn,
				el('div', { class: 'controls' }, [
					el('span', { class: 'select mode' }, [modeSelect]),
					el('span', { class: 'select model' }, [modelSelect]),
					usage,
					sendButton,
				]),
			]),
			summaryBar,
		]),
	);

	function renderProject() {
		const others = state.namedProjects ?? [];
		project.hidden = !state.project || !state.hasFolder;
		project.title = `The assistant reads this project${others.length ? `, and what you named in this chat: ${others.join(', ')}` : ''}. Write the name of another project, or attach it with @, to have it read too. Click to change the project.`;
		project.replaceChildren(el('span', {}, [`Project: ${state.project}`]), ...(others.length ? [el('span', { class: 'named' }, [`+ ${others.join(', ')}`])] : []));
	}

	function renderRunsOn() {
		runsOn.hidden = !state.runsOn;
		runsOn.textContent = `Runs on ${state.runsOn}`;
	}

	/** The end is in view. New content, and a panel that opens below, must then not push it out. */
	let isAtBottom = true;
	messages.addEventListener('scroll', () => isAtBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 40);
	new ResizeObserver(() => {
		if (isAtBottom) {
			scrollDown();
		}
	}).observe(messages);

	function scrollDown() {
		messages.scrollTop = messages.scrollHeight;
	}

	/** The parts of the answer that is being written, with what shows them. @type {{part: any, node: HTMLElement}[]} */
	let liveParts = [];
	/** Text comes in many small pieces: it is drawn once a frame. @type {Set<{part: any, node: HTMLElement}>} */
	const changed = new Set();

	/** @param {any} part */
	function addLivePart(part) {
		const entry = { part, node: renderPart(part) };
		liveParts.push(entry);
		live.insertBefore(entry.node, statusLine);
	}

	/** Shows the answer that is being written from its start. @param {any} [answer] */
	function resetLive(answer) {
		const before = liveParts;
		liveParts = [];
		changed.clear();
		live.replaceChildren(statusLine);
		for (const part of answer?.parts ?? []) {
			const same = before[liveParts.length];
			addLivePart(part);
			if (part.kind === 'text' && same?.part.kind === 'text' && part.text.startsWith(same.part.text)) {
				const entry = liveParts[liveParts.length - 1];
				replaceChanged(same.node, entry.node);
				entry.node.replaceWith(same.node);
				entry.node = same.node;
			}
		}
	}

	/** Gives `node` the children of `next`. Those at the start that are the same stay, so that what the user selects in them stays selected. @param {HTMLElement} node @param {HTMLElement} next */
	function replaceChanged(node, next) {
		const children = [...next.childNodes];
		const first = children.findIndex((child, index) => !node.childNodes[index]?.isEqualNode(child));
		const same = first < 0 ? children.length : first;
		[...node.childNodes].slice(same).forEach(child => child.remove());
		node.append(...children.slice(same));
	}

	/** @param {{part: any, node: HTMLElement}} entry */
	function drawSoon(entry) {
		if (!changed.size) {
			requestAnimationFrame(() => {
				const stick = isAtBottom;
				for (const entry of changed) {
					const node = renderPart(entry.part);
					if (entry.part.kind === 'text') {
						replaceChanged(entry.node, node);
					} else {
						entry.node.replaceWith(node);
						entry.node = node;
					}
				}
				changed.clear();
				if (stick) {
					scrollDown();
				}
			});
		}
		changed.add(entry);
	}

	/** @param {'text' | 'progress'} kind @param {string} text */
	function onDelta(kind, text) {
		const last = liveParts[liveParts.length - 1];
		if (last?.part.kind === kind) {
			last.part.text += text;
			drawSoon(last);
		} else {
			const stick = isAtBottom;
			addLivePart({ kind, text });
			if (stick) {
				scrollDown();
			}
		}
	}

	/** @param {any} step */
	function onStep(step) {
		const entry = liveParts.find(({ part }) => part.step?.id === step.id);
		if (entry) {
			entry.part.step = step;
			drawSoon(entry);
		} else {
			const stick = isAtBottom;
			addLivePart({ kind: 'step', step });
			if (stick) {
				scrollDown();
			}
		}
	}

	/** @param {string} text */
	function setStatus(text) {
		statusLine.textContent = text;
	}

	function renderQueue() {
		queueBar.hidden = !state.queue.length;
		queueBar.replaceChildren(...state.queue.map((text, index) => {
			const remove = messageButton({ type: 'removeQueued', index }, { class: 'small', title: 'Do not send', 'aria-label': 'Do not send' }, [icon('reject')]);
			return el('div', { class: 'queued', title: 'The assistant gets this after its current step' }, [el('span', {}, [text || 'Picture']), remove]);
		}));
		if (state.queue.length) {
			const now = messageButton({ type: 'sendQueued' }, { title: 'Stop the current work and start with this' }, ['Stop and Send Now']);
			queueBar.append(now);
		}
	}

	function renderSummaryBar() {
		summaryBar.hidden = !state.hasFolder;
		const isOn = state.autoSummaries;
		summaryBar.replaceChildren(
			el('span', {}, ['Code summaries']),
			messageButton({ type: 'command', command: 'aiAssist.summarizeCode' }, { class: 'quiet', title: 'Have a model write a sentence about each function and class that is new or changed, for the symbol map' }, ['Update']),
			messageButton({ type: 'command', command: isOn ? 'aiAssist.turnOffSummaryUpdates' : 'aiAssist.turnOnSummaryUpdates' }, {
				class: 'quiet', 'aria-pressed': String(isOn),
				title: isOn ? 'Summaries follow the code by themselves when enough of a function changed. Click to turn that off.' : 'Summaries only change when you press Update. Click to have them follow the code by themselves.',
			}, [isOn ? 'Auto: On' : 'Auto: Off']),
		);
	}

	function renderChips() {
		chips.replaceChildren();
		if (state.activeFile) {
			const file = state.activeFile;
			const toggle = el('button', {
				class: 'active-file',
				'aria-pressed': String(state.useActiveFile),
				title: state.useActiveFile ? `The assistant is told that ${file} is open and where the cursor is. Click to leave that out.` : 'The assistant is not told which file is open. Click to tell it.',
			}, [file.slice(file.lastIndexOf('/') + 1)]);
			toggle.addEventListener('click', () => {
				state.useActiveFile = !state.useActiveFile;
				vscode.postMessage({ type: 'useActiveFile', use: state.useActiveFile });
				renderChips();
			});
			chips.append(toggle);
		}
		state.references.forEach((reference, index) => {
			const remove = messageButton({ type: 'removeReference', index }, { class: 'remove', title: 'Remove', 'aria-label': `Remove ${reference.path}` }, ['×']);
			chips.append(el('span', { class: 'chip' }, [referenceLabel(reference), remove]));
		});
	}

	function renderPending() {
		pendingBar.replaceChildren();
		pendingBar.hidden = !state.pending.length;
		if (!state.pending.length) {
			return;
		}
		/** @param {string} label @param {string} command @param {string} title @param {string} [kind] */
		const action = (label, command, title, kind) => messageButton({ type: 'command', command }, { title, class: kind ?? '' }, [label]);
		pendingBar.append(el('div', { class: 'pending-header' }, [
			el('span', { class: 'title', title: 'Files with changes that wait for review' }, [state.pending.length === 1 ? '1 file' : `${state.pending.length} files`]),
			action('Review', 'aiReview.reviewAll', 'Show all changes side by side', 'quiet'),
			action('Accept All', 'aiReview.acceptAll', 'Accept the changes in all files', 'primary'),
			action('Reject All', 'aiReview.rejectAll', 'Reject the changes in all files', 'quiet'),
		]));
		const list = el('div', { class: 'pending-files' });
		for (const file of state.pending) {
			/** @param {'open' | 'accept' | 'reject'} name */
			const review = name => ({ type: 'review', action: name, uri: file.uri });
			const slash = file.path.lastIndexOf('/');
			const open = messageButton(review('open'), { class: 'pending-file', title: `Go to the changes in ${file.path}` }, [
				el('span', { class: 'name' }, [file.path.slice(slash + 1)]),
				el('span', { class: 'folder' }, [slash > 0 ? file.path.slice(0, slash) : '']),
				...(file.isNew ? [el('span', { class: 'new' }, ['new'])] : file.isDeleted ? [el('span', { class: 'removed' }, ['deleted'])] : []),
				...(file.linesAdded ? [el('span', { class: 'added' }, [`+${file.linesAdded}`])] : []),
				...(file.linesRemoved ? [el('span', { class: 'removed' }, [`−${file.linesRemoved}`])] : []),
			]);
			const reject = messageButton(review('reject'), { class: 'small', title: 'Reject the changes in this file', 'aria-label': `Reject ${file.path}` }, [icon('reject')]);
			const accept = messageButton(review('accept'), { class: 'small', title: 'Accept the changes in this file', 'aria-label': `Accept ${file.path}` }, [icon('accept')]);
			list.append(el('div', { class: 'pending-row' }, [open, accept, reject]));
		}
		pendingBar.append(list);
	}

	/** @param {number} milliseconds */
	function duration(milliseconds) {
		const seconds = Math.max(0, Math.floor(milliseconds / 1000));
		/** @param {number} value */
		const two = value => String(value).padStart(2, '0');
		const hours = Math.floor(seconds / 3600);
		const rest = `${hours ? two(Math.floor(seconds / 60) % 60) : Math.floor(seconds / 60)}:${two(seconds % 60)}`;
		return hours ? `${hours}:${rest}` : rest;
	}

	/** Moves the times of the running commands on. @type {ReturnType<typeof setInterval> | undefined} */
	let clock;

	function renderBackground() {
		clearInterval(clock);
		backgroundBar.hidden = !state.background.length;
		/** @type {(() => void)[]} */
		const times = [];
		const received = Date.now();
		backgroundBar.replaceChildren(el('div', { class: 'pending-files' }, state.background.map(command => {
			/** @param {'show' | 'stop' | 'remove'} action */
			const background = action => ({ type: 'background', action, id: command.id });
			const isRunning = command.state === 'running' || command.state === 'stopping';
			const failed = command.state === 'lost' || (command.state === 'ended' && command.exitCode !== 0);
			const how = command.state === 'stopping' ? 'stopping' : command.state === 'stopped' ? 'stopped' : command.state === 'lost' ? 'gone' : command.state === 'ended' ? (failed ? `exit code ${command.exitCode}` : 'done') : '';
			const time = el('span', { class: 'time' });
			const showTime = () => time.textContent = duration(command.elapsed + (isRunning ? Date.now() - received : 0));
			showTime();
			if (isRunning) {
				times.push(showTime);
			}
			const open = messageButton(background('show'), { class: 'pending-file', title: `${command.command}${command.node ? `\non ${command.node}` : ''}${command.folder ? `\nin ${command.folder}` : ''}\n\nClick to see its output`, 'aria-label': `Background command ${command.id}, ${how || 'running'}: ${command.command}. Show output` }, [
				el('span', { class: 'number' }, [String(command.id)]),
				el('span', { class: `dot ${isRunning ? 'running' : failed ? 'failed' : 'done'}` }),
				el('span', { class: 'command-text' }, [command.command]),
				...(how ? [el('span', { class: 'time' }, [how])] : []),
				time,
			]);
			const end = messageButton(background(isRunning ? 'stop' : 'remove'), { class: 'small', title: isRunning ? 'Stop this command' : 'Remove it from the list, with its output', 'aria-label': `${isRunning ? 'Stop' : 'Remove'} background command ${command.id}` }, [icon(isRunning ? 'stop' : 'reject')]);
			/** @type {HTMLButtonElement} */ (end).disabled = command.state === 'stopping';
			return el('div', { class: 'pending-row' }, [open, end]);
		})));
		if (times.length) {
			clock = setInterval(() => times.forEach(show => show()), 1000);
		}
	}

	/** What shows the messages of the conversation. @type {HTMLElement[]} */
	let shown = [];

	/** Shows the state. The first `kept` messages are as they were. @param {number} kept */
	function render(kept) {
		// Someone who reads further up stays there, unless this is another conversation or has a new message of theirs.
		const top = messages.scrollTop;
		const stick = isAtBottom || !kept || state.history.slice(kept).some((/** @type {any} */ message) => message.role === 'user');
		messages.classList.toggle('busy', state.busy);
		renderSummaryBar();
		// Moving what is selected to another place takes the selection away.
		const selection = getSelection();
		const { anchorNode, anchorOffset = 0, focusNode, focusOffset = 0, isCollapsed = true } = selection ?? {};
		// The last answer can have a button to go on: the one that was last and the one that is now are made again.
		const same = Math.min(kept, shown.length, state.history.length);
		const isMadeAgain = same > 0 && (same === shown.length || same === state.history.length) && state.history[same - 1].role !== 'user';
		const nodes = shown.slice(0, isMadeAgain ? same - 1 : same);
		// The answer that was being written is now the first new one.
		let drawn = kept ? liveParts : [];
		for (let index = nodes.length; index < state.history.length; index++) {
			const isAnswer = index >= kept && state.history[index].role !== 'user';
			nodes.push(renderMessage(state.history[index], index, isAnswer ? drawn : []));
			if (isAnswer) {
				drawn = [];
				liveParts = [];
			}
		}
		for (const node of [...messages.children]) {
			if (!nodes.includes(/** @type {HTMLElement} */(node))) {
				node.remove();
			}
		}
		messages.append(...nodes.filter(node => node.parentElement !== messages));
		shown = nodes;
		if (!state.history.length && !state.busy) {
			const empty = el('div', { class: 'empty' }, [icon('sparkle')]);
			if (state.missingKey || !state.models.length) {
				// The first start: nothing works before this.
				empty.append(
					el('p', { class: 'lead' }, ['Add an API key to start']),
					el('p', {}, [`AI Assist talks to the model with your own key. The provider bills you for what you use. An open model that runs on ${state.onServer ? 'the server' : 'this computer'} needs no key.`]),
					el('div', { class: 'actions' }, [
						actionButton('Add Claude API Key…', { type: 'setKey', provider: 'claude' }, 'primary'),
						serverModels(),
						actionButton('Use OpenAI or the Connector…', { type: 'command', command: 'aiAssist.setApiKey' }, 'quiet'),
					]),
				);
			} else {
				empty.append(
					el('p', { class: 'lead' }, ['Ask about this project, or ask for a change']),
					el('p', {}, ['The mode below decides what the assistant may do: only answer, plan, propose changes, run, or all by itself.']),
				);
				if (state.hasFolder) {
					empty.append(el('div', { class: 'keys' }, [
						el('kbd', {}, [`${modifier}L`]), el('span', {}, ['Add the selected lines to the message']),
						el('kbd', {}, [`${modifier}I`]), el('span', {}, ['Rewrite the selected lines in place']),
						el('kbd', {}, ['@']), el('span', {}, ['Attach files, folders, problems or changes']),
					]));
				}
			}
			if (!state.hasFolder) {
				empty.append(
					el('p', { class: 'notice' }, ['Without an open folder the assistant cannot read or change files.']),
					el('div', { class: 'actions' }, [actionButton('Open Folder…', { type: 'command', command: 'workbench.action.files.openFolder' })]),
				);
			}
			messages.append(empty);
		}
		if (state.busy) {
			messages.append(live);
			resetLive(state.live);
		}
		renderChips();
		renderQueue();

		modelSelect.replaceChildren(...state.models.map(model => el('option', { value: model.id }, [model.label])), el('hr'), el('option', { value: manageModels }, [serverModelsName()]));
		modelSelect.value = state.model ?? '';
		modeSelect.value = state.mode;
		modeSelect.title = modeHelp[state.mode] ?? 'Mode';
		renderRunsOn();
		renderProject();
		renderSendButton();
		renderUsage();
		renderPending();
		renderBackground();
		if (selection && !isCollapsed && anchorNode?.isConnected && focusNode?.isConnected && (selection.anchorNode !== anchorNode || selection.focusNode !== focusNode || selection.anchorOffset !== anchorOffset || selection.focusOffset !== focusOffset)) {
			selection.setBaseAndExtent(anchorNode, Math.min(anchorOffset, lengthOf(anchorNode)), focusNode, Math.min(focusOffset, lengthOf(focusNode)));
		}
		if (stick) {
			scrollDown();
		} else {
			messages.scrollTop = top;
		}
	}

	/** @param {Node} node */
	function lengthOf(node) {
		return node.nodeType === Node.TEXT_NODE ? node.textContent?.length ?? 0 : node.childNodes.length;
	}

	function renderUsage() {
		usage.textContent = tokens ? new Intl.NumberFormat('en', { notation: 'compact' }).format(tokens) : '';
		usage.title = `${tokens.toLocaleString()} tokens: the size of the conversation with everything the assistant looked at. A new chat starts small again.`;
	}

	function hasDraft() {
		return !!input.value.trim() || state.references.some(reference => reference.kind === 'image');
	}

	/** While an answer is written the button stops it, unless there is something to send. */
	function renderSendButton() {
		const stops = state.busy && !hasDraft();
		sendButton.replaceChildren(icon(stops ? 'stop' : 'send'));
		sendButton.title = stops ? 'Stop (Escape)' : state.busy ? 'Send to the assistant while it works (Enter)' : 'Send (Enter)';
		sendButton.setAttribute('aria-label', stops ? 'Stop' : 'Send');
		sendButton.disabled = !state.busy && !hasDraft();
		sendButton.classList.toggle('stop', stops);
	}

	/** Runs while the extension does not know yet what is in the input. @type {ReturnType<typeof setTimeout> | undefined} */
	let typing;

	/** Has the extension keep what is in the input, for when the window closes. */
	function keepInput() {
		clearTimeout(typing);
		typing = undefined;
		vscode.postMessage({ type: 'typed', text: input.value });
	}

	function keepInputSoon() {
		clearTimeout(typing);
		typing = setTimeout(keepInput, 300);
	}

	function send() {
		if (!hasDraft()) {
			if (state.busy) {
				vscode.postMessage({ type: 'stop' });
			}
			return;
		}
		clearTimeout(typing);
		typing = undefined;
		vscode.postMessage({ type: 'send', text: input.value.trim() });
		input.value = '';
		closeSuggestions();
		renderSendButton();
	}

	// --------------------------------------------------------------- @ mentions ---

	/** @type {{kind: string, path: string, detail?: string}[]} */
	let suggestions = [];
	let selected = 0;

	/** The @ word the cursor is in. */
	function mention() {
		const end = input.selectionStart;
		const match = input.value.slice(0, end).match(/(?:^|\s)@([^\s@]*)$/);
		return match ? { query: match[1], start: end - match[1].length - 1, end } : undefined;
	}

	function askSuggestions() {
		const at = mention();
		if (at) {
			vscode.postMessage({ type: 'suggest', query: at.query });
		} else {
			closeSuggestions();
		}
	}

	function closeSuggestions() {
		suggestions = [];
		suggestionList.hidden = true;
	}

	function renderSuggestions() {
		suggestionList.hidden = !suggestions.length;
		suggestionList.replaceChildren(...suggestions.map((item, index) => {
			const path = item.path.replace(/\/$/, '');
			const slash = path.lastIndexOf('/');
			const row = el('div', { class: 'suggestion', role: 'option', 'aria-selected': String(index === selected) }, [
				el('span', { class: 'name' }, [`${path.slice(slash + 1)}${item.kind === 'folder' ? '/' : ''}`]),
				el('span', { class: 'folder' }, [item.detail ?? (slash > 0 ? path.slice(0, slash) : '')]),
			]);
			// Before the input loses the focus.
			row.addEventListener('mousedown', event => {
				event.preventDefault();
				pick(index);
			});
			return row;
		}));
		suggestionList.children[selected]?.scrollIntoView({ block: 'nearest' });
	}

	/** @param {number} index */
	function pick(index) {
		const item = suggestions[index];
		const at = mention();
		if (!item || !at) {
			return;
		}
		// The name stays in the text, so that the sentence still says which file is meant.
		input.setRangeText(`@${item.path} `, at.start, at.end, 'end');
		keepInputSoon();
		vscode.postMessage({ type: 'attach', kind: item.kind, path: item.path });
		closeSuggestions();
		renderSendButton();
	}

	sendButton.addEventListener('click', send);
	input.addEventListener('input', () => {
		askSuggestions();
		renderSendButton();
		keepInputSoon();
	});
	input.addEventListener('blur', () => {
		closeSuggestions();
		if (typing !== undefined) {
			keepInput();
		}
	});
	input.addEventListener('keydown', event => {
		if (event.isComposing) {
			return;
		}
		if (suggestions.length) {
			const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? suggestions.length - 1 : 0;
			if (step) {
				selected = (selected + step) % suggestions.length;
				renderSuggestions();
			} else if (event.key === 'Enter' || event.key === 'Tab') {
				pick(selected);
			} else if (event.key === 'Escape') {
				closeSuggestions();
			} else {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			if (hasDraft()) {
				send();
			}
		} else if (event.key === 'Escape' && state.busy) {
			vscode.postMessage({ type: 'stop' });
		}
	});
	input.addEventListener('paste', event => {
		const pictures = [...event.clipboardData?.items ?? []].filter(item => item.type.startsWith('image/'));
		// A copied piece of a document can come as text and as a picture of it: the text is meant.
		if (!pictures.length || event.clipboardData?.types.includes('text/plain')) {
			return;
		}
		event.preventDefault();
		for (const picture of pictures) {
			const file = picture.getAsFile();
			if (file) {
				const reader = new FileReader();
				reader.addEventListener('load', () => vscode.postMessage({ type: 'attachImage', mediaType: file.type, data: String(reader.result).replace(/^[^,]*,/, '') }));
				reader.readAsDataURL(file);
			}
		}
	});
	modelSelect.addEventListener('change', () => {
		if (modelSelect.value === manageModels) {
			// An action and not a model.
			modelSelect.value = state.model ?? '';
			vscode.postMessage({ type: 'command', command: 'aiAssist.manageServerModels' });
			return;
		}
		state.model = modelSelect.value;
		vscode.postMessage({ type: 'setModel', id: modelSelect.value });
	});
	modeSelect.addEventListener('change', () => {
		state.mode = modeSelect.value;
		modeSelect.title = modeHelp[state.mode] ?? 'Mode';
		vscode.postMessage({ type: 'setMode', mode: modeSelect.value });
	});

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message.type) {
			case 'state':
				message.project = state.project;
				message.namedProjects = state.namedProjects;
				message.history = [...state.history.slice(0, message.kept), ...message.history];
				if (JSON.stringify(message.models) !== JSON.stringify(state.models)) {
					// Their names are in the messages.
					message.kept = 0;
				}
				state = message;
				if (!state.busy) {
					setStatus('');
				}
				render(message.kept);
				break;
			case 'delta':
				setStatus('');
				onDelta(message.kind, message.text);
				break;
			case 'step':
				setStatus('');
				onStep(message.step);
				break;
			case 'status':
				setStatus(message.text);
				break;
			case 'usage':
				tokens = message.tokens;
				renderUsage();
				break;
			case 'missingKey':
				state.missingKey = message.provider;
				if (!state.history.length && !state.busy) {
					render(0);
				}
				break;
			case 'queue':
				state.queue = message.queue;
				renderQueue();
				break;
			case 'references':
				state.references = message.references;
				renderChips();
				renderSendButton();
				break;
			case 'activeFile':
				state.activeFile = message.path;
				renderChips();
				break;
			case 'suggestions':
				// An answer to what was typed before is of no use.
				if (mention()?.query === message.query) {
					suggestions = message.items;
					selected = 0;
					renderSuggestions();
				}
				break;
			case 'draft':
				input.value = [message.text, input.value.trim()].filter(text => text).join('\n\n');
				input.focus();
				renderSendButton();
				keepInput();
				break;
			case 'typed':
				// From before the window was closed.
				if (!input.value) {
					input.value = message.text;
					renderSendButton();
				}
				break;
			case 'pending':
				state.pending = message.files;
				renderPending();
				break;
			case 'project':
				state.project = message.name;
				state.namedProjects = message.named;
				renderProject();
				break;
			case 'runsOn':
				state.runsOn = message.name;
				renderRunsOn();
				break;
			case 'background':
				state.background = message.commands;
				renderBackground();
				break;
			case 'focus':
				input.focus();
				break;
		}
	});

	vscode.postMessage({ type: 'ready' });
})();
