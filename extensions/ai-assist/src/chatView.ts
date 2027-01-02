/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { setApiKey } from './apiKey';
import { Attachments, Reference, referenceText } from './attachments';
import { ChatMessage, currentPlan, describeWork, Draft, forWebview, joinDrafts, newAnswer, Step } from './chatMessages';
import { ChatEntry, ChatStore, FileSnapshot } from './chatStore';
import { BackgroundCommands, describeBackground } from './background';
import { canRunCommands, describeShell } from './commands';
import { DecisionLog, LoggedRequest } from './decisionLog';
import { selectedLines } from './documents';
import { Marks } from './marks';
import { agentLoop, ChatImage, ChatTurn, describeProblem, friendly, ImageType, imageTypes, isCancellation, ToolInput, ToolOutcome } from './model';
import { isRiskyCommand, Mode, toMode } from './modes';
import { isNotebook } from './notebooks';
import { PendingEdits, ReviewSnapshot } from './pendingEdits';
import { choosePlace, runsOnServer } from './place';
import { Projects, Said, Scope } from './projects';
import { chatPrompt } from './prompts';
import { readRules, Rules, rulesFolders } from './rules';
import { followRunLocation, runLocation } from './runLocation';
import { ModelChoice, Provider, Settings } from './settings';
import { duration, keepEnds, plainOutput } from './textEdits';
import { SymbolMap } from './symbolMap';
import { appendToLog, exists } from './tempFiles';
import { toolsFor } from './toolDefinitions';
import { ToolLog, WorkspaceTools } from './tools';

// The chat panel: a webview that shows the conversation, and the code that runs a message.

/** An answer that is being written. */
interface Run {
	readonly source: vscode.CancellationTokenSource;
	readonly history: ChatMessage[];
	readonly chat: string;
	/** The files as they were before the current user message. */
	snapshots: FileSnapshot[];
	messageId: string;
	answer: ChatMessage;
	log: ToolLog;
	/** Written while the answer was; goes to the model between two rounds. */
	queue: Draft[];
	/** What the answer may read: the project, and what the user named in the conversation. */
	scope: Promise<Scope>;
	/** The mode that the model knows of. */
	toldMode: Mode;
	/** The commands that wait for the user's answer. */
	readonly questions: Map<Step, (allowed: boolean) => void>;
	/** The open points of a plan that wait for the user's answer. */
	readonly choices: Map<Step, (answer: string | undefined) => void>;
	/** Resolves when the answer is complete and saved. */
	end?: Promise<void>;
}

const viewCommands = ['aiReview.acceptAll', 'aiReview.rejectAll', 'aiReview.reviewAll', 'aiAssist.setApiKey', 'aiAssist.openSettings', 'aiAssist.openGlobalRules', 'aiAssist.manageServerModels', 'aiAssist.manageApiKeys', 'aiAssist.summarizeCode', 'aiAssist.turnOnSummaryUpdates', 'aiAssist.turnOffSummaryUpdates', 'workbench.action.files.openFolder'] as const;
type ViewCommand = typeof viewCommands[number];

export type CommandAnswer = 'run' | 'always' | 'skip';

/** Messages from the webview. */
type FromView =
	| { readonly type: 'ready' }
	| { readonly type: 'send'; readonly text: string }
	| { readonly type: 'typed'; readonly text: string }
	| { readonly type: 'stop' }
	| { readonly type: 'continue' }
	| { readonly type: 'sendQueued' }
	| { readonly type: 'removeQueued'; readonly index: number }
	| { readonly type: 'answerCommand'; readonly id: number; readonly answer: CommandAnswer }
	| { readonly type: 'answerQuestion'; readonly id: number; readonly answer: string }
	| { readonly type: 'restore'; readonly index: number }
	| { readonly type: 'suggest'; readonly query: string }
	| { readonly type: 'attach'; readonly kind: 'file' | 'folder' | 'problems' | 'changes'; readonly path: string }
	| { readonly type: 'attachImage'; readonly mediaType: string; readonly data: string }
	| { readonly type: 'useActiveFile'; readonly use: boolean }
	| { readonly type: 'copy'; readonly text: string }
	| { readonly type: 'insert'; readonly text: string }
	| { readonly type: 'setModel'; readonly id: string }
	| { readonly type: 'setMode'; readonly mode: Mode }
	| { readonly type: 'removeReference'; readonly index: number }
	| { readonly type: 'open'; readonly path: string; readonly line?: number; readonly endLine?: number }
	| { readonly type: 'review'; readonly action: 'open' | 'accept' | 'reject'; readonly uri: string }
	| { readonly type: 'background'; readonly action: 'show' | 'stop' | 'remove'; readonly id: number }
	| { readonly type: 'setKey'; readonly provider: Provider }
	| { readonly type: 'choosePlace' }
	| { readonly type: 'chooseProject' }
	| { readonly type: 'chooseRunLocation' }
	| { readonly type: 'command'; readonly command: ViewCommand };

/** Where the one conversation was kept before there were several. */
const historyKey = 'aiAssist.chat.history';
const currentKey = 'aiAssist.chat.current';
const allowedCommandsKey = 'aiAssist.allowedCommands';
/** Largest picture the models take, base64 encoded. */
const maxImageLength = 5_000_000;
/** What the chat shows of the output of a command. */
const maxShownOutput = 8000;
/** A background command that ran longer than this is not stopped by a single click. */
const askBeforeStopping = 10 * 60 * 1000;
const modeKey = 'aiAssist.chat.mode';
const renamesKey = 'aiAssist.renames';
/** More than that between a message and going back to before it is not followed. */
const maxRenames = 1000;

/** A file or folder that got another address, for going back to before that. */
interface Rename {
	readonly from: string;
	readonly to: string;
	readonly at: number;
}

export class ChatView implements vscode.WebviewViewProvider, vscode.Disposable {

	static readonly viewId = 'aiAssist.chat';

	private view: vscode.WebviewView | undefined;
	private chat: string;
	private history: ChatMessage[] = [];
	private readonly loaded: Promise<void>;
	private references: Reference[] = [];
	/** What is in the input box. */
	private typed = '';
	private keptDraft = '';
	private useActiveFile = true;
	/** Also the answer that is being written goes by it, from its next step on. */
	private mode: Mode;
	private running: Run | undefined;
	/** The conversations that were left while an answer was written, until what there is of it is saved. */
	private readonly ending = new Map<string, Promise<void>>();
	private lastStep = 0;
	private readonly store: ChatStore;
	private readonly attachments: Attachments;
	private readonly decisions: DecisionLog;
	private readonly subscription: vscode.Disposable;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly settings: Settings,
		private readonly tools: WorkspaceTools,
		private readonly pending: PendingEdits,
		private readonly marks: Marks,
		private readonly background: BackgroundCommands,
		private readonly symbols: SymbolMap,
		private readonly projects: Projects,
	) {
		this.store = new ChatStore(context);
		this.attachments = new Attachments(tools);
		this.decisions = new DecisionLog((file, text) => appendToLog(tools.resolve('.'), file, text), async path => {
			try {
				return !!((await vscode.workspace.fs.stat(tools.resolve(path))).type & vscode.FileType.File);
			} catch {
				return false;
			}
		});
		this.chat = context.workspaceState.get<string>(currentKey) ?? crypto.randomUUID();
		this.loaded = this.load();
		this.mode = toMode(context.workspaceState.get(modeKey));
		this.subscription = vscode.Disposable.from(
			pending.onDidChangeEdits(() => this.post({ type: 'pending', files: this.pendingFiles() })),
			projects.onDidChange(() => this.postProject()),
			followRunLocation(() => this.post({ type: 'runsOn', name: this.runsOn() })),
			background.onDidChange(() => this.post({ type: 'background', commands: this.backgroundCommands() })),
			vscode.workspace.onDidRenameFiles(({ files }) => this.keepRenames(files)),
			vscode.window.onDidChangeWindowState(({ focused }) => focused && this.background.refresh()),
			vscode.window.onDidChangeActiveTextEditor(() => this.post({ type: 'activeFile', path: this.activeFile() })),
			vscode.window.onDidChangeActiveNotebookEditor(() => this.post({ type: 'activeFile', path: this.activeFile() })),
		);
	}

	private async load(): Promise<void> {
		const old = this.context.workspaceState.get<ChatMessage[]>(historyKey);
		if (old?.length) {
			this.history = old;
			await this.save();
		} else {
			this.history = await this.store.load<ChatMessage>(this.chat) ?? [];
		}
		await this.context.workspaceState.update(historyKey, undefined);
		const draft = await this.store.loadDraft();
		if (draft) {
			this.keptDraft = JSON.stringify(draft);
			this.typed = [draft.text, this.typed].filter(text => text).join('\n\n');
			this.references = [...draft.references, ...this.references];
		}
	}

	/** Keeps what was not sent yet, for when the window closes: the input, what is attached, and the messages that wait for the assistant. */
	private async keepDraft(): Promise<void> {
		await this.loaded;
		const { text, references } = joinDrafts([...this.running?.queue ?? [], ...(this.typed.trim() || this.references.length ? [{ text: this.typed, references: this.references }] : [])]);
		const draft: Draft | undefined = text.trim() || references.length ? { text, references } : undefined;
		const kept = draft ? JSON.stringify(draft) : '';
		if (kept !== this.keptDraft) {
			this.keptDraft = kept;
			await this.store.saveDraft(draft);
		}
	}

	dispose(): void {
		this.running?.source.cancel();
		this.subscription.dispose();
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
		const math = vscode.Uri.joinPath(this.context.extensionUri, 'math-out');
		view.webview.options = { enableScripts: true, localResourceRoots: [media, math] };
		const nonce = crypto.randomBytes(16).toString('base64');
		const script = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.js'));
		const style = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css'));
		const mathScript = view.webview.asWebviewUri(vscode.Uri.joinPath(math, 'math.js'));
		const mathStyle = view.webview.asWebviewUri(vscode.Uri.joinPath(math, 'katex.min.css'));
		view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; font-src ${view.webview.cspSource}; img-src data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${mathStyle}" rel="stylesheet">
<link href="${style}" rel="stylesheet">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${mathScript}"></script>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
		view.webview.onDidReceiveMessage((message: FromView) => this.onMessage(message));
		view.onDidChangeVisibility(() => {
			if (view.visible) {
				this.background.refresh();
			}
		});
		view.onDidDispose(() => {
			if (this.view === view) {
				this.view = undefined;
			}
		});
	}

	private post(message: object): void {
		this.view?.webview.postMessage(message);
	}

	/** The messages the webview has. */
	private shown: readonly ChatMessage[] = [];

	/** The model that the webview shows as the picked one. */
	private shownModel: ModelChoice | undefined;

	private async postState(): Promise<void> {
		await this.loaded;
		const [models, model, missingKey] = await Promise.all([this.settings.choices(), this.settings.current('chat'), this.settings.missingKey()]);
		this.shownModel = models.find(({ id }) => id === model);
		// Only what is new: a long conversation has megabytes, and over SSH they come from the server.
		const history = this.history.slice();
		const changed = history.findIndex((message, index) => message !== this.shown[index]);
		const kept = changed < 0 ? history.length : changed;
		this.shown = history;
		this.post({
			type: 'state',
			kept,
			history: history.slice(kept).map(forWebview),
			live: this.running?.answer,
			queue: this.running?.queue.map(draft => draft.text) ?? [],
			activeFile: this.activeFile(),
			useActiveFile: this.useActiveFile,
			references: this.references,
			models: models.map(choice => ({ id: choice.id, label: choice.label })),
			model,
			missingKey,
			onServer: runsOnServer(),
			runsOn: this.runsOn(),
			mode: this.mode,
			busy: !!this.running,
			pending: this.pendingFiles(),
			background: this.backgroundCommands(),
			hasFolder: !!vscode.workspace.workspaceFolders?.length,
			autoSummaries: this.settings.summaryAutoUpdate,
		});
		await this.postProject();
	}

	/** Shows which project the assistant reads, and what the user named besides it in this conversation. */
	private async postProject(): Promise<void> {
		const { chat } = this;
		const scope = await this.scope();
		if (chat === this.chat) {
			this.post({ type: 'project', name: this.projects.name, named: scope.named.map(uri => this.tools.display(uri)) });
		}
	}

	/** What may be read for the next step of the conversation, with what `draft` names. */
	private scope(draft?: Draft, history = this.history): Promise<Scope> {
		const messages = history.filter(({ role }) => role === 'user').map(({ content, references }) => ({ text: content, references: references ?? [] }));
		return this.projects.scope([...messages, ...(draft ? [draft] : [])].map(({ text, references }): Said => ({
			text, paths: references.filter(({ kind }) => !kind || kind === 'lines' || kind === 'file' || kind === 'folder').map(({ path }) => path),
		})));
	}

	/** The machine that commands run on, where there is a choice. */
	private runsOn(): string | undefined {
		const location = canRunCommands(this.context) ? runLocation() : undefined;
		return location && (location.node?.name ?? location.host);
	}

	/** The files that wait for review, as the webview shows them. */
	private pendingFiles() {
		return this.pending.list().map(file => ({
			uri: file.uri.toString(),
			path: this.tools.display(file.uri),
			isNew: file.isNew,
			isDeleted: file.isDeleted,
			linesAdded: file.linesAdded,
			linesRemoved: file.linesRemoved,
		}));
	}

	/** The background commands, as the webview shows them. */
	private backgroundCommands() {
		return this.background.list().map(({ id, command, folder, node, state, exitCode, startedAt, endedAt }) => ({
			// How long and not since when: the clock of a server can differ.
			id, command, folder, node, state, exitCode, elapsed: (endedAt ?? Date.now()) - startedAt,
		}));
	}

	private async actOnBackground(action: 'show' | 'stop' | 'remove', id: number): Promise<void> {
		const command = this.background.get(id);
		if (!command) {
			return;
		}
		if (action === 'show') {
			this.background.show(id);
		} else if (action === 'remove') {
			await this.background.remove(id);
		} else {
			if (Date.now() - command.startedAt > askBeforeStopping) {
				const stop = vscode.l10n.t("Stop");
				const picked = await vscode.window.showWarningMessage(vscode.l10n.t("Stop this command? It has been running for {0}.", duration(Date.now() - command.startedAt)), { modal: true, detail: command.command }, stop);
				if (picked !== stop) {
					return;
				}
			}
			await this.background.stop(id);
		}
	}

	private async save(chat = this.chat, history = this.history): Promise<void> {
		if (!history.length) {
			return;
		}
		if (chat === this.chat && this.context.workspaceState.get(currentKey) !== chat) {
			// The first conversation of a workspace: the next start shows it again.
			await this.context.workspaceState.update(currentKey, chat);
		}
		const first = history.find(message => message.role === 'user');
		await this.store.save(chat, (first?.content ?? '').replace(/\s+/g, ' ').slice(0, 80), history);
	}

	/** Shows the panel and puts the cursor in its input box. */
	async show(): Promise<void> {
		await vscode.commands.executeCommand(`${ChatView.viewId}.focus`);
		this.post({ type: 'focus' });
	}

	/** Starts an empty conversation. The current one stays in the list. */
	newChat(): Promise<void> {
		return this.switchTo(crypto.randomUUID(), []);
	}

	private async switchTo(chat: string, history: ChatMessage[]): Promise<void> {
		await this.loaded;
		const run = this.running;
		run?.source.cancel();
		if (run?.end) {
			const end = run.end.finally(() => this.ending.delete(run.chat));
			this.ending.set(run.chat, end);
		}
		this.running = undefined;
		this.updateBadge();
		this.chat = chat;
		this.history = history;
		this.references = [];
		this.keepDraft();
		this.marks.clear();
		await this.context.workspaceState.update(currentKey, chat);
		await this.postState();
		// The size is the one of the conversation that was left.
		this.post({ type: 'usage', tokens: 0 });
		if (run?.queue.length) {
			this.giveBack(joinDrafts(run.queue.splice(0)));
		}
	}

	/** Puts a message that was not sent back into the input. */
	private giveBack(draft: Draft): void {
		this.references = [...draft.references, ...this.references];
		this.post({ type: 'references', references: this.references });
		this.returnText(draft.text);
	}

	/** Puts `text` before what is in the input. */
	private returnText(text: string): void {
		this.typed = [text, this.typed.trim()].filter(part => part).join('\n\n');
		this.keepDraft();
		this.post({ type: 'draft', text });
	}

	/** Lets the user pick an earlier conversation, or delete some. */
	async pickChat(): Promise<void> {
		await this.loaded;
		type Item = vscode.QuickPickItem & { readonly entry: ChatEntry };
		const remove: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: vscode.l10n.t("Delete") };
		const items = () => this.store.list().map((entry): Item => ({
			label: entry.title || vscode.l10n.t("(no title)"),
			description: `${new Date(entry.updated).toLocaleString()}${entry.id === this.chat ? ` · ${vscode.l10n.t("current")}` : ''}`,
			buttons: entry.id === this.chat ? [] : [remove],
			entry,
		}));
		const picker = vscode.window.createQuickPick<Item>();
		picker.placeholder = vscode.l10n.t("Earlier chats in this workspace");
		picker.items = items();
		picker.onDidTriggerItemButton(async ({ item }) => {
			await this.ending.get(item.entry.id);
			await this.store.delete(item.entry.id);
			picker.items = items();
		});
		picker.onDidAccept(async () => {
			const entry = picker.selectedItems[0]?.entry;
			picker.hide();
			if (entry && entry.id !== this.chat) {
				// The answer that was stopped by leaving the conversation is a part of it.
				await this.ending.get(entry.id);
				await this.switchTo(entry.id, await this.store.load<ChatMessage>(entry.id) ?? []);
				await this.show();
			}
		});
		picker.onDidHide(() => picker.dispose());
		picker.show();
	}

	/** The model lists or keys changed. */
	async refresh(): Promise<void> {
		this.settings.refresh();
		await this.postState();
	}

	/** Attaches the selection of the active editor to the next message. */
	async addSelection(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.selection.isEmpty) {
			return;
		}
		const range = selectedLines(editor);
		await this.attach({
			kind: 'lines',
			// A cell has an address of its own.
			path: this.tools.display(vscode.window.activeNotebookEditor?.notebook.uri ?? editor.document.uri),
			startLine: range.start.line + 1,
			endLine: range.end.line + 1,
			text: editor.document.getText(range),
		});
		await this.show();
	}

	/** Attaches what is selected in the terminal to the next message. */
	async addTerminalSelection(): Promise<void> {
		const terminal = vscode.window.activeTerminal;
		const text = terminal?.selection?.trim();
		if (text) {
			await this.attach({ kind: 'terminal', path: terminal!.name, text: keepEnds(text, 60_000) });
			await this.show();
		}
	}

	/** Attaches files or folders to the next message. */
	async addFiles(uris: readonly vscode.Uri[]): Promise<void> {
		for (const uri of uris.filter(uri => vscode.workspace.getWorkspaceFolder(uri))) {
			const isFolder = !!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory);
			await this.attach({ kind: isFolder ? 'folder' : 'file', path: `${this.tools.display(uri)}${isFolder ? '/' : ''}` });
		}
		await this.show();
	}

	private async attach(reference: Reference): Promise<void> {
		const isSame = (other: Reference) => other.kind === reference.kind && other.path === reference.path && other.startLine === reference.startLine && other.endLine === reference.endLine;
		if (reference.kind === 'image' || reference.kind === 'terminal' || !this.references.some(isSame)) {
			this.references.push(reference);
		}
		this.keepDraft();
		this.post({ type: 'references', references: this.references });
	}

	private async onMessage(message: FromView): Promise<void> {
		switch (message.type) {
			case 'ready':
				this.shown = [];
				await this.postState();
				if (this.typed) {
					this.post({ type: 'typed', text: this.typed });
				}
				break;
			case 'typed':
				this.typed = message.text;
				await this.keepDraft();
				break;
			case 'send':
				this.typed = '';
				await this.send(message.text);
				break;
			case 'stop':
				this.stop();
				break;
			case 'continue':
				await this.continue();
				break;
			case 'sendQueued': {
				// Stops the work and starts again with what was written meanwhile.
				const run = this.running;
				const drafts = run?.queue.splice(0) ?? [];
				this.keepDraft();
				if (run && drafts.length) {
					run.source.cancel();
					await run.end;
					if (this.chat === run.chat) {
						await this.start(joinDrafts(drafts));
					} else {
						this.giveBack(joinDrafts(drafts));
					}
				}
				break;
			}
			case 'removeQueued':
				this.running?.queue.splice(message.index, 1);
				this.postQueue();
				break;
			case 'answerCommand':
				await this.answerCommand(message.answer, message.id);
				break;
			case 'answerQuestion':
				this.answerQuestion(message.answer, message.id);
				break;
			case 'restore':
				await this.restore(message.index);
				break;
			case 'suggest':
				this.post({ type: 'suggestions', query: message.query, items: await this.attachments.suggest(message.query) });
				break;
			case 'attach':
				await this.attach({ kind: message.kind, path: message.path });
				break;
			case 'attachImage':
				if (!imageTypes.includes(message.mediaType as ImageType) || message.data.length > maxImageLength) {
					vscode.window.showWarningMessage(vscode.l10n.t("The picture cannot be attached: it has to be PNG, JPEG, GIF or WebP and smaller than 3.5 MB."));
				} else {
					await this.attach({ kind: 'image', path: vscode.l10n.t("Picture"), image: { mediaType: message.mediaType as ImageType, data: message.data } });
				}
				break;
			case 'useActiveFile':
				this.useActiveFile = message.use;
				break;
			case 'copy':
				await vscode.env.clipboard.writeText(message.text);
				break;
			case 'insert':
				await this.insert(message.text);
				break;
			case 'setModel':
				await this.settings.remember('chat', message.id);
				this.post({ type: 'missingKey', provider: await this.settings.missingKey() });
				break;
			case 'setMode':
				this.mode = toMode(message.mode);
				await this.context.workspaceState.update(modeKey, this.mode);
				break;
			case 'removeReference':
				this.references.splice(message.index, 1);
				this.keepDraft();
				this.post({ type: 'references', references: this.references });
				break;
			case 'open':
				await this.open(message.path, message.line, message.endLine);
				break;
			case 'review': {
				const file = this.pending.list().find(file => file.uri.toString() === message.uri);
				if (file && message.action === 'open') {
					await this.pending.reveal(file.uri, false);
				} else if (message.action === 'open') {
					// It was decided since.
					await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(message.uri));
				} else if (file) {
					await this.pending.decideFile(message.action === 'accept' ? 'aiReview.acceptFile' : 'aiReview.rejectFile', file.uri);
				}
				break;
			}
			case 'background':
				await this.actOnBackground(message.action, message.id);
				break;
			case 'setKey':
				if (await setApiKey(this.settings, message.provider)) {
					await this.refresh();
					const last = this.history[this.history.length - 1];
					if ((last?.problem?.kind === 'noKey' || last?.problem?.kind === 'badKey') && await this.settings.key(message.provider)) {
						// What was asked could not be sent for lack of the key.
						await this.continue();
					}
				}
				break;
			case 'chooseRunLocation':
				await vscode.commands.executeCommand('openremotessh.nodes.chooseRunLocation');
				break;
			case 'chooseProject':
				await vscode.commands.executeCommand('coreView.chooseProject');
				break;
			case 'choosePlace':
				await choosePlace();
				break;
			case 'command':
				if (viewCommands.includes(message.command)) {
					await vscode.commands.executeCommand(message.command);
				}
				break;
		}
	}

	private async open(path: string, line?: number, endLine?: number): Promise<void> {
		try {
			const uri = this.tools.resolve(path);
			const isGone = await vscode.workspace.fs.stat(uri).then(() => false, err => err instanceof vscode.FileSystemError && err.code === 'FileNotFound');
			if (isGone) {
				vscode.window.showWarningMessage(vscode.l10n.t("{0} is no longer there. It was moved, renamed or deleted.", path));
				return;
			}
			if (isNotebook(uri)) {
				await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
				return;
			}
			const document = await vscode.workspace.openTextDocument(uri);
			const editor = await vscode.window.showTextDocument(document, { preview: false });
			if (line) {
				const first = Math.min(document.lineCount, line) - 1;
				const last = Math.min(document.lineCount, endLine ?? line) - 1;
				editor.selection = new vscode.Selection(first, 0, first, 0);
				editor.revealRange(new vscode.Range(first, 0, last, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
			}
		} catch (err) {
			vscode.window.showWarningMessage(vscode.l10n.t("Could not open {0}: {1}", path, friendly(err)));
		}
	}

	/** Puts code from an answer at the cursor of the active editor. */
	private async insert(text: string): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			vscode.window.showWarningMessage(vscode.l10n.t("Open a file to insert the code into."));
			return;
		}
		await editor.edit(edit => edit.replace(editor.selection, text));
		await vscode.window.showTextDocument(editor.document, editor.viewColumn);
	}

	/** The file in the active editor, when it belongs to the workspace. */
	private activeFile(): string | undefined {
		const uri = vscode.window.activeNotebookEditor?.notebook.uri ?? vscode.window.activeTextEditor?.document.uri;
		return uri && vscode.workspace.getWorkspaceFolder(uri) ? this.tools.display(uri) : undefined;
	}

	/** What the editor shows, for the model: the active file and where the cursor is. */
	private editorContext(scope: Scope): string | undefined {
		const active = vscode.window.activeNotebookEditor?.notebook.uri ?? vscode.window.activeTextEditor?.document.uri;
		if (active && !scope.contains(active)) {
			return this.useActiveFile && vscode.workspace.getWorkspaceFolder(active) ? '<editor>A file of another project is open, which you do not read.</editor>' : undefined;
		}
		const notebook = vscode.window.activeNotebookEditor?.notebook.uri;
		if (this.useActiveFile && notebook && vscode.workspace.getWorkspaceFolder(notebook)) {
			return `<editor file="${this.tools.display(notebook)}"></editor>`;
		}
		const editor = vscode.window.activeTextEditor;
		if (!this.useActiveFile || !editor || !vscode.workspace.getWorkspaceFolder(editor.document.uri)) {
			return undefined;
		}
		const { start, end } = selectedLines(editor);
		const where = editor.selection.isEmpty
			? `cursor at line ${start.line + 1}`
			: `lines ${start.line + 1}-${end.line + 1} selected`;
		return `<editor file="${this.tools.display(editor.document.uri)}" language="${editor.document.languageId}">${where}</editor>`;
	}

	/** The folder of the file that is open, when that goes along. */
	private activeFolder(): string | undefined {
		const uri = this.useActiveFile ? vscode.window.activeTextEditor?.document.uri : undefined;
		return uri && vscode.workspace.getWorkspaceFolder(uri) ? path.posix.dirname(this.tools.display(uri)).replace(/^\.$/, '') : undefined;
	}

	/** A user message as the model gets it. `before` is what the assistant did since the last one. */
	private userTurn(message: ChatMessage, before = ''): ChatTurn {
		const parts = [
			`[Mode: ${toMode(message.mode)}]`,
			before,
			message.context ?? '',
			...(message.references ?? []).map(referenceText),
		];
		return {
			role: 'user',
			content: `${parts.filter(part => part).join('\n')}\n\n${message.content}`,
			images: message.references?.flatMap(reference => reference.image ?? []),
		};
	}

	/** The conversation as the model gets it: text turns that alternate, starting with the user. */
	private turns(): ChatTurn[] {
		const out: { role: 'user' | 'assistant'; content: string; images?: readonly ChatImage[] }[] = [];
		let done: string[] = [];
		for (const message of this.history) {
			let turn: ChatTurn;
			if (message.role === 'user') {
				turn = this.userTurn(message, done.length ? `<your_work_so_far>\n${done.join('\n')}\n</your_work_so_far>` : '');
				done = [];
			} else {
				done.push(...describeWork(message));
				turn = { role: 'assistant', content: message.content };
			}
			if (!turn.content.trim()) {
				continue;
			}
			const last = out[out.length - 1];
			if (last?.role === turn.role) {
				last.content += `\n\n${turn.content}`;
				last.images = [...last.images ?? [], ...turn.images ?? []];
			} else {
				out.push({ ...turn });
			}
		}
		while (out.length && out[0].role !== 'user') {
			out.shift();
		}
		return out;
	}

	/** Sends a message as if the user typed it, in the current mode or in `mode`. Resolves when the answer is complete. */
	async ask(text: string, mode?: Mode): Promise<void> {
		if (mode) {
			this.mode = toMode(mode);
			await this.context.workspaceState.update(modeKey, this.mode);
		}
		await this.send(text);
	}

	/** Sends a message, or lines it up when an answer is being written. */
	private async send(text: string): Promise<void> {
		await this.loaded;
		if (!text.trim() && !this.references.some(reference => reference.kind === 'image')) {
			return;
		}
		const draft = { text: text.trim(), references: this.references };
		this.references = [];
		this.post({ type: 'references', references: [] });
		if (this.running) {
			const { queue, choices } = this.running;
			queue.push(draft);
			this.postQueue();
			// It takes the place of an answer to what the assistant asks.
			choices.forEach(resolve => resolve(undefined));
			return;
		}
		await this.start(draft);
	}

	/** Ends the answer that is being written. */
	stop(): void {
		this.running?.source.cancel();
	}

	private postQueue(): void {
		this.keepDraft();
		this.post({ type: 'queue', queue: this.running?.queue.map(draft => draft.text) ?? [] });
	}

	/** Goes on after an answer that ended early. */
	async continue(): Promise<void> {
		const last = this.history[this.history.length - 1];
		if (this.running || last?.role !== 'assistant') {
			return;
		}
		const question = this.history[this.history.length - 2];
		if (!last.content.trim() && !last.parts?.length && question?.role === 'user') {
			// Nothing came of it: the same again.
			const again = { ...question, mode: this.mode };
			this.history.splice(-2, 2, again);
			await this.run(again);
		} else {
			await this.start({ text: vscode.l10n.t("Continue from where you stopped."), references: [] });
		}
	}

	private async userMessage(draft: Draft): Promise<ChatMessage> {
		const scope = await this.scope(draft);
		const references = await this.attachments.resolve(draft.references, scope);
		const context = await this.messageContext(scope);
		return { role: 'user', id: crypto.randomUUID(), content: draft.text, mode: this.mode, references, context };
	}

	/** What the editor adds to a message by itself. */
	private async messageContext(scope: Scope): Promise<string | undefined> {
		const editor = this.editorContext(scope);
		await this.background.refresh();
		const commands = this.background.list().map(command => describeBackground({ ...command, command: command.command.replace(/\s+/g, ' ').slice(0, 300) }).replace('\n', ' '));
		return [...(editor ? [editor] : []), ...(commands.length ? [`<background_commands>\n${commands.join('\n')}\n</background_commands>`] : [])].join('\n') || undefined;
	}

	private async start(draft: Draft): Promise<void> {
		const chat = this.chat;
		const message = await this.userMessage(draft);
		if (this.chat !== chat) {
			this.giveBack(draft);
			return;
		}
		if (this.running) {
			// Another message was faster.
			this.running.queue.push(draft);
			this.postQueue();
			return;
		}
		this.history.push(message);
		this.keepDraft();
		await this.run(message);
	}

	/** Has the model answer `question`, the last message of the conversation. */
	private async run(question: ChatMessage): Promise<void> {
		const run: Run = {
			source: new vscode.CancellationTokenSource(),
			history: this.history,
			chat: this.chat,
			snapshots: [],
			messageId: question.id ?? '',
			answer: newAnswer(),
			log: newLog(),
			queue: [],
			scope: this.scope(),
			toldMode: this.mode,
			questions: new Map(),
			choices: new Map(),
		};
		this.running = run;
		run.end = this.answer(run);
		await run.end;
		// Written after the model asked for messages for the last time. After a stop it goes back to the
		// input: a stop is not a reason to start again.
		if (this.chat === run.chat && !this.running && run.queue.length) {
			if (run.answer.unfinished) {
				this.giveBack(joinDrafts(run.queue));
			} else {
				await this.start(joinDrafts(run.queue));
			}
		}
	}

	private async answer(run: Run): Promise<void> {
		// What the user saw when asking. The state that is shown from here on can have another one.
		const { shownModel } = this;
		await Promise.all([this.save(), this.postState()]);
		const isCurrent = () => this.running === run;
		const post = (message: object) => {
			if (isCurrent()) {
				this.post(message);
			}
		};
		const add = (kind: 'text' | 'progress', delta: string) => {
			const parts = run.answer.parts!;
			const last = parts[parts.length - 1];
			if (last?.kind === kind) {
				last.text += delta;
			} else {
				parts.push({ kind, text: delta });
			}
			post({ type: 'delta', kind, text: delta });
		};
		let provider: Provider = 'claude';
		try {
			const pick = await this.settings.resolveShown(shownModel);
			provider = pick.provider;
			run.answer.model = pick.model;
			const withCommands = canRunCommands(this.context);
			const scope = await run.scope;
			const [workspace, rules, symbolMap] = await Promise.all([this.tools.describe(scope), readRules(rulesFolders(scope.current), this.settings.globalRules, uri => this.tools.display(uri)), this.symbols.forMessage(scope, this.activeFolder())]);
			this.showRules(run, rules);
			await agentLoop({
				pick,
				system: chatPrompt,
				workspace: [workspace, ...(withCommands ? [describeShell()] : []), ...(rules ? [rules.text] : []), ...(symbolMap ? [symbolMap] : [])].join('\n\n'),
				turns: this.turns(),
				tools: () => toolsFor(this.mode, withCommands),
				maxRounds: this.settings.maxToolRounds,
				runTool: (name, input) => this.runTool(run, name, input, `AI (${pick.model})`, post),
				takeMessage: () => this.takeQueued(run, pick.model),
				takeNote: () => this.takeNewMode(run),
				onText: delta => {
					run.answer.content += delta;
					add('text', delta);
				},
				onProgress: delta => add('progress', delta),
				onStatus: status => post({ type: 'status', text: status }),
				onNotice: notice => {
					run.answer.notices!.push(notice);
					run.answer.unfinished = true;
				},
				onUsage: tokens => post({ type: 'usage', tokens }),
			}, run.source.token);
		} catch (err) {
			run.answer.unfinished = true;
			if (isCancellation(err) || run.source.token.isCancellationRequested) {
				run.answer.notices!.push(vscode.l10n.t("Stopped."));
			} else {
				const { kind, message } = describeProblem(err, provider);
				run.answer.error = message;
				run.answer.problem = { kind, provider };
			}
		} finally {
			run.source.dispose();
		}
		this.complete(run);
		run.history.push(run.answer);
		await this.save(run.chat, run.history);
		if (isCurrent()) {
			this.running = undefined;
			await this.postState();
		}
	}

	/** Shows which rules go along: those in files come from the project, and the assistant follows them. */
	private showRules(run: Run, rules: Rules | undefined): void {
		const files = rules?.files ?? [];
		const globalRules = !!rules?.global;
		const shown = run.history.findLast(message => message.rules);
		const question = run.history[run.history.length - 1];
		if (question?.role === 'user' && (files.join('\n') !== (shown?.rules ?? []).join('\n') || globalRules !== !!shown?.globalRules)) {
			// A new object: the webview has the old one.
			run.history[run.history.length - 1] = { ...question, rules: files, globalRules };
			this.postState();
		}
	}

	/** Writes down what the current answer did. */
	private complete(run: Run): void {
		const { answer, log } = run;
		answer.edited = [...log.edited.values()].map(uri => this.tools.display(uri));
		answer.marks = log.marks.map(mark => ({ path: mark.path, startLine: mark.startLine, endLine: mark.endLine, note: mark.note }));
		for (const part of answer.parts!) {
			if (part.kind === 'step' && (part.step.state === 'running' || part.step.state === 'waiting')) {
				part.step.state = 'stopped';
			}
		}
	}

	/** What the user wrote meanwhile, as the next message of the conversation; what follows is a new answer. */
	private takeQueued(run: Run, model: string): ChatTurn | undefined {
		if (!run.queue.length || this.running !== run) {
			return undefined;
		}
		const draft = joinDrafts(run.queue.splice(0));
		this.keepDraft();
		this.complete(run);
		// Files attached now are only named: the model is at work and can read them.
		const references = draft.references.filter(reference => reference.text !== undefined || reference.image);
		const named = draft.references.filter(reference => !references.includes(reference)).map(reference => reference.path);
		const message: ChatMessage = {
			role: 'user',
			id: crypto.randomUUID(),
			content: named.length ? `${draft.text}\n\n(${named.map(name => `@${name}`).join(' ')})` : draft.text,
			mode: this.mode,
			references,
		};
		run.toldMode = this.mode;
		run.history.push(run.answer, message);
		run.scope = this.scope(undefined, run.history);
		run.answer = { ...newAnswer(), model };
		run.log = newLog();
		run.snapshots = [];
		run.messageId = message.id!;
		this.save();
		this.postState();
		return this.userTurn(message);
	}

	/** Tells the model that the user changed the mode since it heard of it last. */
	private takeNewMode(run: Run): string | undefined {
		if (run.toldMode === this.mode || this.running !== run) {
			return undefined;
		}
		run.toldMode = this.mode;
		return `[Mode: ${this.mode}]\nThe user changed to this mode while you were working. Go on with the task by its rules and with its tools; what it does not allow stays undone, also when the mode before did allow it.`;
	}

	private async runTool(run: Run, name: string, input: ToolInput, by: string, post: (message: object) => void): Promise<ToolOutcome> {
		const step: Step = {
			id: ++this.lastStep,
			tool: name,
			...this.tools.describeCall(name, input),
			...(name === 'run_command' ? { command: String(input.command).trim(), ...(input.background ? { kind: 'background' } : {}) } : {}),
			state: 'running',
		};
		run.answer.parts!.push({ kind: 'step', step });
		const update = () => post({ type: 'step', step });
		update();
		let lastOutput = 0;
		const scope = await run.scope;
		const outcome = await this.tools.run(name, input, {
			by,
			scope,
			log: run.log,
			token: run.source.token,
			willChange: uri => this.keepSnapshot(run, uri),
			didChange: async (uri, before) => {
				await this.keepSnapshot(run, uri, before);
			},
			onChanges: ({ files, notes }) => {
				step.changes = files.map(({ uri, kind }) => ({ uri: uri.toString(), path: this.tools.display(uri), kind }));
				step.notes = notes;
				update();
			},
			approve: async ({ kind, command, folder, node, reason, text }) => {
				step.command = command;
				step.kind = kind;
				step.folder = folder;
				step.node = node;
				step.reason = reason;
				step.text = text;
				const allowed = await this.approve(run, step, update);
				step.text = undefined;
				update();
				return allowed;
			},
			ask: async question => {
				step.question = question;
				const answer = await this.choose(run, step, update);
				step.answer = answer;
				return answer;
			},
			plan: currentPlan([...run.history, run.answer]),
			record: (reasons, decisions) => this.decisions.record(this.loggedRequest(run), reasons, decisions),
			act: (decision, action) => this.decisions.act(this.loggedRequest(run), decision, action).catch(error => console.error('[ai-assist] could not write the log of decisions', error)),
			hasMessage: () => run.queue.length > 0,
			onOutput: output => {
				step.output = plainOutput(output.slice(-maxShownOutput));
				if (Date.now() - lastOutput > 150) {
					lastOutput = Date.now();
					update();
				}
			},
		}).catch((error): ToolOutcome => ({ ok: false, text: `Tool failed: ${error instanceof Error ? error.message : String(error)}` }));
		step.path ??= outcome.path;
		if (step.state === 'running') {
			step.state = run.source.token.isCancellationRequested && step.kind !== 'background' ? 'stopped' : outcome.ok ? 'done' : 'failed';
		}
		if (step.command && step.state !== 'skipped') {
			// The first line says how it ended.
			step.problem = outcome.ok ? undefined : outcome.text.split('\n')[0];
		} else if (!outcome.ok) {
			step.problem = outcome.text.slice(0, 300);
		}
		update();
		return outcome;
	}

	/** The message that `run` works on, for the log of decisions. */
	private loggedRequest(run: Run): LoggedRequest {
		return { id: run.messageId, chat: run.chat, mode: this.mode, text: run.history.findLast(({ role }) => role === 'user')?.content ?? '' };
	}

	/**
	 * Keeps `uri` as it is before the first change that comes from the current user message. Returns how to
	 * forget it when the change was not made: going back would take away what the user does in the file.
	 */
	private async keepSnapshot(run: Run, uri: vscode.Uri, before?: ReviewSnapshot): Promise<() => Promise<void>> {
		const { messageId, snapshots } = run;
		if (!messageId || snapshots.some(snapshot => snapshot.uri === uri.toString())) {
			return async () => { };
		}
		const snapshot: FileSnapshot = { uri: uri.toString(), at: Date.now(), state: before ?? await this.pending.snapshot(uri) };
		snapshots.push(snapshot);
		await this.store.saveCheckpoint(run.chat, messageId, snapshots);
		return async () => {
			snapshots.splice(snapshots.indexOf(snapshot), 1);
			await this.store.saveCheckpoint(run.chat, messageId, snapshots);
		};
	}

	// --- commands and changes that need the user's word

	/** Shows that `step` waits, and has it among `waiting` until the user answers. A stop gives `stopped`. */
	private async waitForUser<T>(run: Run, step: Step, update: () => void, waiting: Map<Step, (answer: T) => void>, stopped: T): Promise<T> {
		step.state = 'waiting';
		update();
		const answer = await new Promise<T>(resolve => {
			const cancellation = run.source.token.onCancellationRequested(() => resolve(stopped));
			waiting.set(step, answer => {
				cancellation.dispose();
				resolve(answer);
			});
			this.updateBadge();
		});
		waiting.delete(step);
		this.updateBadge();
		return answer;
	}

	private async approve(run: Run, step: Step, update: () => void): Promise<boolean> {
		if (this.mode === 'auto' && canAlwaysRun(step) && !step.reason && !isRiskyCommand(step.command ?? '')) {
			return true;
		}
		// The folder and the node count too: the same command does something else elsewhere.
		if (canAlwaysRun(step) && this.context.workspaceState.get<string[]>(allowedCommandsKey, []).includes(commandKey(step))) {
			return true;
		}
		const allowed = await this.waitForUser(run, step, update, run.questions, false);
		step.state = allowed ? 'running' : 'skipped';
		update();
		return allowed;
	}

	/** Answers the command `id`, or the one that waits when none is given. Returns whether there was one. */
	async answerCommand(answer: CommandAnswer, id?: number): Promise<boolean> {
		for (const [step, resolve] of this.running?.questions ?? []) {
			if (id === undefined || step.id === id) {
				if (answer === 'always' && canAlwaysRun(step)) {
					const allowed = this.context.workspaceState.get<string[]>(allowedCommandsKey, []);
					await this.context.workspaceState.update(allowedCommandsKey, [...allowed, commandKey(step)]);
				}
				resolve(answer !== 'skip');
				return true;
			}
		}
		return false;
	}

	/** Has the user decide a point of a plan. */
	private async choose(run: Run, step: Step, update: () => void): Promise<string | undefined> {
		const answer = await this.waitForUser(run, step, update, run.choices, undefined);
		step.state = answer !== undefined || run.source.token.isCancellationRequested ? 'running' : 'skipped';
		return answer;
	}

	/** What the user wrote last, which also tells their language. */
	get lastQuestion(): string | undefined {
		return this.history.findLast(({ role }) => role === 'user')?.content;
	}

	/** Whether the assistant is working on an answer. */
	get isBusy(): boolean {
		return !!this.running;
	}

	/** Whether a question of a plan waits for the user. */
	get isAsking(): boolean {
		return !!this.running?.choices.size;
	}

	/** Answers the question `id` of a plan, or the one that waits when none is given. Returns whether there was one. */
	answerQuestion(answer: string, id?: number): boolean {
		for (const [step, resolve] of this.running?.choices ?? []) {
			if ((id === undefined || step.id === id) && answer.trim()) {
				resolve(answer.trim());
				return true;
			}
		}
		return false;
	}

	/** Forgets the commands that run without a question. */
	async forgetAllowedCommands(): Promise<void> {
		await this.context.workspaceState.update(allowedCommandsKey, undefined);
		vscode.window.showInformationMessage(vscode.l10n.t("AI Assist asks again before every command in this workspace."));
	}

	/** Tells on the icon of the panel that a question waits, for when the panel is not visible. */
	private updateBadge(): void {
		if (this.view) {
			const waiting = (this.running?.questions.size ?? 0) + (this.running?.choices.size ?? 0);
			this.view.badge = waiting ? { value: waiting, tooltip: vscode.l10n.t("The assistant waits for your answer") } : undefined;
		}
		vscode.commands.executeCommand('setContext', 'aiAssist.commandWaiting', !!this.running?.questions.size);
	}

	// --- going back

	private async keepRenames(files: readonly { readonly oldUri: vscode.Uri; readonly newUri: vscode.Uri }[]): Promise<void> {
		const at = Date.now();
		const renames = this.context.workspaceState.get<Rename[]>(renamesKey, []);
		await this.context.workspaceState.update(renamesKey, [...renames, ...files.map(({ oldUri, newUri }): Rename => ({ from: oldUri.toString(), to: newUri.toString(), at }))].slice(-maxRenames));
	}

	/** Where the file is now that was at `uri` at the time `at`. */
	private async follow(uri: string, at: number | undefined): Promise<string> {
		let now = uri;
		for (const rename of at === undefined ? [] : this.context.workspaceState.get<Rename[]>(renamesKey, [])) {
			if (rename.at >= at! && (now === rename.from || now.startsWith(`${rename.from}/`))) {
				now = `${rename.to}${now.slice(rename.from.length)}`;
			}
		}
		// It can have been moved back by something that does not tell, such as git.
		return now !== uri && !await exists(vscode.Uri.parse(now)) && await exists(vscode.Uri.parse(uri)) ? uri : now;
	}

	/** Puts files and conversation back to before the user message at `index` and returns the message to the input. */
	async restore(index: number, confirmed = false): Promise<void> {
		await this.loaded;
		const message = this.history[index];
		if (message?.role !== 'user' || this.running) {
			return;
		}
		// Of each file, the state before the first message that changed it.
		const files = new Map<string, FileSnapshot>();
		for (const { role, id } of this.history.slice(index)) {
			for (const file of role === 'user' && id ? await this.store.loadCheckpoint(this.chat, id) : []) {
				const uri = await this.follow(file.uri, file.at);
				if (!files.has(uri)) {
					files.set(uri, file);
				}
			}
		}
		if (!confirmed) {
			const names = [...files.keys()].map(uri => this.tools.display(vscode.Uri.parse(uri)));
			const go = vscode.l10n.t("Go Back");
			const picked = await vscode.window.showWarningMessage(vscode.l10n.t("Go back to before this message?"), {
				modal: true,
				detail: names.length
					? vscode.l10n.t("These files become what they were before it. Changes you made in them since are lost, too:\n{0}\n\nFiles that commands created stay, and what they did elsewhere is not undone. The message returns to the input box.", names.slice(0, 15).join('\n') + (names.length > 15 ? '\n…' : ''))
					: vscode.l10n.t("The assistant changed no files since. The message returns to the input box."),
			}, go);
			if (picked !== go || this.running || this.history[index] !== message) {
				return;
			}
		}
		const failed: string[] = [];
		for (const [now, file] of files) {
			const uri = vscode.Uri.parse(now);
			try {
				await this.pending.restore(uri, file.state);
			} catch (error) {
				failed.push(`${this.tools.display(uri)}: ${friendly(error)}`);
			}
		}
		if (failed.length) {
			// The conversation stays, so that it can be tried again.
			vscode.window.showErrorMessage(vscode.l10n.t("Some files could not be put back: {0}", failed.join('; ')));
			return;
		}
		this.history.length = index;
		this.references = [...message.references ?? [], ...this.references];
		await (index ? this.save() : this.store.delete(this.chat));
		await this.postState();
		this.returnText(message.content);
	}
}

function newLog(): ToolLog {
	return { edited: new Map(), marks: [], started: new Set() };
}

function canAlwaysRun({ kind }: Step): boolean {
	return kind !== 'stop' && kind !== 'change' && kind !== 'important';
}

/** What Always Run allows. In the background a command has no time limit, so that is allowed on its own. */
function commandKey(step: Step): string {
	return JSON.stringify([step.command, step.folder ?? '', ...(step.kind === 'background' ? ['background'] : []), ...(step.node ? [{ node: step.node }] : [])]);
}

