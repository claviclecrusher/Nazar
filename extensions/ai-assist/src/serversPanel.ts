/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as os from 'os';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { describeProblem, isCancellation } from './model';
import { isAtLeast, lookAt, ModelServer, parseAddress, ServerKind, serverNames } from './modelServers';
import { LoadedModel, Ollama, OllamaModel } from './ollama';
import { canInstall, freeSpace, install, interruptedDownloads, isInstalled, modelsFolder, ownBaseUrl, start } from './ownOllama';
import { runsOnServer } from './place';
import { ServerConnectionError, ServerError } from './serverRequest';
import { Settings } from './settings';

/** The model that is offered for download. The numbers are those of its makers and of the Ollama library. */
const recommended = { model: 'muse-glimmer-1.5:30b', name: 'Muse Glimmer 1.5', size: 19e9, needsVersion: '0.40.25' };

/** Messages from the webview. */
type FromView =
	| { readonly type: 'ready' | 'refresh' | 'download' | 'downloadOther' | 'cancel' | 'addServer' | 'changeTime' | 'changeLength' }
	| { readonly type: 'removeServer'; readonly server: string }
	| { readonly type: 'use' | 'unload' | 'delete'; readonly server: string; readonly model: string };

/** What the webview shows of a model. */
interface ModelRow {
	readonly name: string;
	readonly about: string;
	readonly memory: string;
	readonly isInUse: boolean;
	/** The chat reads and changes files with tools. */
	readonly canChat: boolean;
	readonly canUnload: boolean;
	readonly canDelete: boolean;
}

interface ServerRow {
	readonly server: string;
	readonly name: string;
	readonly address: string;
	readonly note: string;
	readonly problem: string;
	readonly canRemove: boolean;
	readonly models: readonly ModelRow[];
}

/** What is being downloaded, or how that ended. */
interface Download {
	readonly state: 'running' | 'failed' | 'done';
	readonly text: string;
	/** From 0 to 1, when it is known. */
	readonly part?: number;
	/** The next download goes on from here. That of Ollama itself starts again. */
	readonly goesOn?: boolean;
}

const gigabytes = (bytes: number) => `${bytes < 10e9 ? (bytes / 1e9).toFixed(1) : Math.round(bytes / 1e9)} GB`;

/** How long the models of other programs than Ollama stay in memory. Nazar cannot take them out. */
function memoryNote(kind: ServerKind): string {
	switch (kind) {
		case 'vllm': return vscode.l10n.t("vLLM keeps its model in memory until it is stopped. Nazar cannot unload it.");
		case 'llamacpp': return vscode.l10n.t("llama.cpp keeps its model in memory unless it is started with --sleep-idle-seconds, such as 900 for 15 minutes. Nazar cannot unload it.");
		case 'lmstudio': return vscode.l10n.t("LM Studio unloads the models that it loaded for a request when nobody asks them any more. Those you loaded there yourself stay.");
		case 'other': return vscode.l10n.t("Nazar cannot tell how long this server keeps its models in memory.");
		case 'ollama': return vscode.l10n.t("Everybody who uses this Ollama shares its models. The last question decides when a model leaves the memory and how much it sees, also for the others.");
	}
}

/** The graphics cards of NVIDIA, with their memory. Empty without one. */
async function graphicsCards(): Promise<string> {
	try {
		const { stdout } = await promisify(execFile)('nvidia-smi', ['--query-gpu=name,memory.total,memory.used', '--format=csv,noheader,nounits'], { timeout: 5000 });
		return stdout.trim().split('\n').map(line => {
			const [name, total, used] = line.split(',').map(part => part.trim());
			const size = (mebibytes: string) => Math.round(Number(mebibytes) / 1024);
			return vscode.l10n.t("{0}: {1} of {2} GB in use", name, size(used), size(total));
		}).join('\n');
	} catch {
		return '';
	}
}

/** The tab "Models on the Server": which model servers there are and what they offer, and downloads for Ollama. */
export class ServersPanel implements vscode.Disposable {

	private panel: vscode.WebviewPanel | undefined;
	private download: Download | undefined;
	private source: AbortController | undefined;
	private timer: NodeJS.Timeout | undefined;
	/** The last look at the servers, so that an older one that took longer does not replace it. */
	private look = 0;
	private cards: Promise<string> | undefined;
	private readonly subscription: vscode.Disposable;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly settings: Settings,
		private readonly onDidChangeModels: () => Promise<void>,
	) {
		this.subscription = vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('aiAssist.local')) {
				this.update();
			}
		});
	}

	dispose(): void {
		this.source?.abort();
		this.subscription.dispose();
		this.panel?.dispose();
	}

	show(): void {
		if (this.panel) {
			this.panel.reveal();
			return;
		}
		const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
		const title = runsOnServer() ? vscode.l10n.t("Models on the Server") : vscode.l10n.t("Local Models");
		const panel = this.panel = vscode.window.createWebviewPanel('aiAssist.serverModels', title, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media] });
		panel.iconPath = new vscode.ThemeIcon('server');
		panel.onDidDispose(() => {
			this.panel = undefined;
			clearTimeout(this.timer);
		});
		panel.onDidChangeViewState(() => panel.visible && this.update());
		panel.webview.onDidReceiveMessage((message: FromView) => this.onMessage(message).catch(error => vscode.window.showErrorMessage(this.describe(error))));
		const { webview } = panel;
		const nonce = crypto.randomBytes(16).toString('base64');
		const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
		webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${resource('keys.css')}" rel="stylesheet">
<link href="${resource('servers.css')}" rel="stylesheet">
</head>
<body>
<main id="servers"></main>
<script nonce="${nonce}" src="${resource('servers.js')}"></script>
</body>
</html>`;
	}

	private describe(error: unknown): string {
		// What Ollama says about a download is about the model, and not about a question to it.
		return error instanceof ServerError ? /pull model manifest: file does not exist/.test(error.message) ? vscode.l10n.t("The library of Ollama has no model with this name.") : error.message : error instanceof ServerConnectionError ? vscode.l10n.t("The connection to the model server ended: {0}", error.message) : describeProblem(error, 'local').message;
	}

	private async onMessage(message: FromView): Promise<void> {
		if (message.type !== 'ready') {
			this.forgetEnd();
		}
		switch (message.type) {
			case 'ready': return this.update();
			case 'refresh':
				this.cards = undefined;
				await this.onDidChangeModels();
				return this.update();
			case 'download': return this.downloadModel(recommended.model, recommended.size);
			case 'downloadOther': return this.downloadOther();
			case 'cancel': return this.source?.abort();
			case 'addServer': return this.addServer();
			case 'changeTime': return void await vscode.commands.executeCommand('workbench.action.openSettings', '@id:aiAssist.local.unloadAfterMinutes,aiAssist.local.effort');
			case 'changeLength':
				// Every server has its own, because their GPUs are different.
				return void await (runsOnServer() ? vscode.commands.executeCommand('workbench.action.openRemoteSettings', { query: '@id:aiAssist.local.contextLength' })
					: vscode.commands.executeCommand('workbench.action.openSettings', '@id:aiAssist.local.contextLength'));
			case 'removeServer': {
				await this.settings.removeServer(message.server);
				await this.onDidChangeModels();
				return this.update();
			}
		}
		const server = (await this.settings.servers()).find(({ baseUrl }) => baseUrl === message.server);
		if (!server?.models.some(({ id }) => id === message.model)) {
			return this.update();
		}
		switch (message.type) {
			case 'use':
				await this.use(server, message.model);
				break;
			case 'unload': {
				const ollama = new Ollama(server.baseUrl, server.key);
				if (server.baseUrl !== ownBaseUrl && !ollama.wasAsked(message.model)) {
					const unload = vscode.l10n.t("Unload");
					const picked = await vscode.window.showWarningMessage(vscode.l10n.t("Unload {0}?", message.model), {
						modal: true, detail: vscode.l10n.t("This window has not used it. Somebody else may be using it, and would have to wait until it is loaded again."),
					}, unload);
					if (picked !== unload) {
						return;
					}
				}
				await ollama.unload(message.model);
				break;
			}
			case 'delete': {
				const remove = vscode.l10n.t("Delete");
				const picked = await vscode.window.showWarningMessage(vscode.l10n.t("Delete {0} from the disk?", message.model), {
					modal: true, detail: vscode.l10n.t("It is gone for everybody who uses this Ollama ({0}). To use it again it has to be downloaded again.", URL.parse(server.baseUrl)?.host ?? server.baseUrl),
				}, remove);
				if (picked !== remove) {
					return;
				}
				await new Ollama(server.baseUrl, server.key).remove(message.model);
				await this.onDidChangeModels();
				break;
			}
		}
		await this.update();
	}

	private async use(server: Pick<ModelServer, 'baseUrl'>, model: string): Promise<void> {
		await this.settings.remember('chat', this.settings.localId(server, model));
		await this.onDidChangeModels();
	}

	private async addServer(): Promise<void> {
		const typed = await vscode.window.showInputBox({
			title: vscode.l10n.t("Address of a Model Server"),
			prompt: runsOnServer() ? vscode.l10n.t("AI Assist runs on the SSH server, so that server has to reach this address. \"localhost\" means that server.") : vscode.l10n.t("An OpenAI-compatible server, such as Ollama, vLLM, llama.cpp or LM Studio."),
			placeHolder: 'http://localhost:8000/v1',
			ignoreFocusOut: true,
			validateInput: value => parseAddress(value) ? undefined : vscode.l10n.t("Enter an address that starts with http:// or https://."),
		});
		const baseUrl = typed && parseAddress(typed);
		if (!baseUrl) {
			return;
		}
		const key = await vscode.window.showInputBox({
			title: vscode.l10n.t("Key of {0}", baseUrl), prompt: vscode.l10n.t("Leave empty when it needs none. The key is stored encrypted on your computer and is only sent to this address."), password: true, ignoreFocusOut: true,
		});
		if (key === undefined) {
			return;
		}
		await this.settings.addServer(baseUrl, key.trim());
		await this.onDidChangeModels();
		await this.update();
		const found = await lookAt({ baseUrl, key: key.trim() || undefined, isGiven: true });
		if (found?.problem) {
			vscode.window.showWarningMessage(vscode.l10n.t("The address is added, but no model server answers there yet. {0}", this.describe(found.problem)));
		}
	}

	private async downloadOther(): Promise<void> {
		const model = (await vscode.window.showInputBox({
			title: vscode.l10n.t("Download a Model"),
			prompt: vscode.l10n.t("Its name in the Ollama library (ollama.com/library), as for \"ollama pull\"."),
			placeHolder: 'qwen3-coder:30b',
			ignoreFocusOut: true,
			validateInput: value => /^[\w.-]+([/:][\w.-]+)*$/.test(value.trim()) ? undefined : vscode.l10n.t("Enter a name such as qwen3-coder:30b."),
		}))?.trim();
		if (model) {
			await this.downloadModel(model, 0);
		}
	}

	/** The Ollama to download `model` for. Undefined when one has to be installed first. */
	private async target(model: string): Promise<ModelServer | undefined> {
		const isNewEnough = ({ version }: ModelServer) => model !== recommended.model || !!version && isAtLeast(version, recommended.needsVersion);
		return (await this.settings.servers()).find(server => server.kind === 'ollama' && !server.problem && isNewEnough(server));
	}

	/** Downloads `model`, and before it Ollama where that is missing or too old for the model. */
	private async downloadModel(model: string, size: number): Promise<void> {
		if (this.source) {
			return;
		}
		const source = this.source = new AbortController();
		let goesOn = false;
		try {
			let server = await this.target(model);
			if (!server) {
				if (!canInstall()) {
					this.end({ state: 'failed', text: vscode.l10n.t("Install Ollama {0} or newer from ollama.com/download first, and start it. Nazar installs it by itself on Linux only.", recommended.needsVersion) });
					return;
				}
				const isUpdate = await isInstalled();
				const go = isUpdate ? vscode.l10n.t("Update and Download") : vscode.l10n.t("Install and Download");
				const picked = await vscode.window.showInformationMessage(isUpdate ? vscode.l10n.t("Update the Ollama of Nazar on {0}?", os.hostname()) : vscode.l10n.t("Install Ollama on {0}?", os.hostname()), {
					modal: true, detail: (isUpdate ? vscode.l10n.t("It is stopped for that, also when another window uses it.") + ' ' : '') + vscode.l10n.t("Ollama is the program that runs the model, which needs version {0} or newer. Nazar downloads it from ollama.com into your home folder (~/.local/share/nazar/ollama), without the rights of an administrator. An Ollama that is there already stays as it is. Then the model is downloaded to {1}.", recommended.needsVersion, modelsFolder),
				}, go);
				if (picked !== go) {
					return;
				}
			}
			const free = !server || server.baseUrl === ownBaseUrl ? await freeSpace(modelsFolder) : undefined;
			if (free !== undefined && free + await interruptedDownloads() < size) {
				this.end({ state: 'failed', text: vscode.l10n.t("The model needs {0} in {1}, and there are {2}. Another folder can be set with the variable OLLAMA_MODELS in ~/.profile.", gigabytes(size), modelsFolder, gigabytes(free)) });
				return;
			}
			const name = model === recommended.model ? recommended.name : model;
			const done = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t("Downloading {0}", name), cancellable: true }, async (progress, token) => {
				token.onCancellationRequested(() => source.abort());
				let last = 0;
				const report = (what: string, completed: number, total: number, isForced = false) => {
					if (isForced || Date.now() - last > 500) {
						last = Date.now();
						const part = total ? vscode.l10n.t("{0} of {1}", gigabytes(completed), gigabytes(total)) : '';
						const text = part ? `${what}: ${part}` : what;
						// The title of the notification says already which model it is.
						progress.report({ message: what === name ? part : text });
						this.setDownload({ state: 'running', text, part: total ? completed / total : undefined, goesOn });
					}
				};
				if (!server) {
					report(vscode.l10n.t("Installing Ollama"), 0, 0, true);
					await install(source.signal, (completed, total) => report(vscode.l10n.t("Installing Ollama"), completed, total));
					await start();
					// It is there from now on, also when the download of the model fails.
					await this.onDidChangeModels();
					server = { baseUrl: ownBaseUrl, kind: 'ollama', models: [], isGiven: true };
				}
				goesOn = true;
				report(vscode.l10n.t("Starting the download"), 0, 0, true);
				await new Ollama(server.baseUrl, server.key).pull(model, source.signal, ({ status, completed, total }) =>
					total && completed < total ? report(name, completed, total) : report(total ? vscode.l10n.t("Checking the download") : status, 0, 0));
				return server;
			});
			this.end({ state: 'done', text: vscode.l10n.t("{0} is ready.", name) });
			await this.onDidChangeModels();
			await this.update();
			const use = vscode.l10n.t("Use in Chat");
			vscode.window.showInformationMessage(vscode.l10n.t("{0} is ready.", name), use).then(async picked => {
				if (picked === use) {
					this.forgetEnd();
					await this.use(done, model);
					await this.update();
				}
			});
		} catch (error) {
			if (source.signal.aborted || isCancellation(error)) {
				this.end({ state: 'failed', text: goesOn ? vscode.l10n.t("The download was stopped. The next one goes on from there.") : vscode.l10n.t("The installation of Ollama was stopped. The next one starts again.") });
			} else {
				this.end({ state: 'failed', text: this.describe(error) });
			}
		} finally {
			this.source = undefined;
			this.update();
		}
	}

	private setDownload(download: Download): void {
		this.download = download;
		this.panel?.webview.postMessage({ type: 'download', download });
	}

	/** How a download ended is news only until the next thing is done. */
	private forgetEnd(): void {
		if (this.download?.state !== 'running') {
			this.download = undefined;
		}
	}

	private end(download: Download): void {
		this.setDownload(download);
		if (!this.panel?.visible && download.state === 'failed') {
			vscode.window.showErrorMessage(download.text);
		}
	}

	private async row(server: ModelServer, current: string | undefined): Promise<ServerRow> {
		const loaded = server.kind === 'ollama' && !server.problem ? await new Ollama(server.baseUrl, server.key).loaded(3000).catch(() => []) : [];
		return {
			server: server.baseUrl,
			name: [server.kind === 'other' ? vscode.l10n.t("Model server") : serverNames[server.kind], ...(server.version ? [server.version] : []), ...(server.baseUrl === ownBaseUrl ? [vscode.l10n.t("installed by Nazar")] : [])].join(' · '),
			address: URL.parse(server.baseUrl)?.host ?? server.baseUrl,
			note: server.problem || server.baseUrl === ownBaseUrl ? '' : memoryNote(server.kind),
			problem: !server.problem ? '' : server.problem instanceof ServerError && server.problem.status === 401 ? vscode.l10n.t("A program answers there that asks for a key. If it is a model server, add its address with the key.") : this.describe(server.problem),
			canRemove: this.settings.addedServers.includes(server.baseUrl),
			models: server.models.map(({ id }) => modelRow(id, server.details?.find(({ name }) => name === id), loaded.find(({ name }) => name === id), this.settings.localId(server, id) === current)),
		};
	}

	private async update(): Promise<void> {
		if (!this.panel) {
			return;
		}
		clearTimeout(this.timer);
		const look = ++this.look;
		const current = this.settings.current('chat');
		const [servers, cards] = await Promise.all([this.settings.servers(), this.cards ??= graphicsCards()]);
		const rows = await Promise.all(servers.map(async server => this.row(server, await current)));
		if (look !== this.look || !this.panel) {
			return;
		}
		const isThere = servers.some(({ models }) => models.some(({ id }) => id === recommended.model || id === 'muse-glimmer-1.5:latest'));
		this.panel.webview.postMessage({
			type: 'state',
			host: runsOnServer() ? os.hostname() : '',
			cards,
			servers: rows,
			unloadAfter: this.settings.run.unloadAfter,
			contextLength: this.settings.run.contextLength.toLocaleString('en'),
			hasOllama: servers.some(({ kind, problem }) => kind === 'ollama' && !problem),
			canInstall: canInstall(),
			recommended: isThere ? undefined : { name: recommended.name, size: gigabytes(recommended.size) },
			download: this.download,
		});
		if (this.panel.visible) {
			// What is in memory changes by itself.
			this.timer = setTimeout(() => {
				this.cards = undefined;
				this.update();
			}, 10_000);
		}
	}
}

function modelRow(name: string, details: OllamaModel | undefined, loaded: LoadedModel | undefined, isInUse: boolean): ModelRow {
	const hasTools = !details?.capabilities?.length || details.capabilities.includes('tools');
	const about = !details ? [] : details.isRemote ? [vscode.l10n.t("runs in the cloud of Ollama: your code leaves this server")] : [
		details.parameters, details.quantization, vscode.l10n.t("{0} on the disk", gigabytes(details.size)),
		hasTools ? undefined : vscode.l10n.t("without tools, so only for inline edits, completions and summaries"),
	].filter(part => part);
	return { name, about: about.join(' · '), memory: loaded ? describeMemory(loaded) : '', isInUse, canChat: hasTools, canUnload: !!loaded, canDelete: !!details };
}

function describeMemory({ size, sizeOnGpu, expiresAt, contextLength }: LoadedModel): string {
	const onGpu = size ? Math.round(sizeOnGpu / size * 100) : 0;
	const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
	return [
		onGpu >= 100 ? vscode.l10n.t("In the memory of the GPU: {0}", gigabytes(size)) : onGpu ? vscode.l10n.t("In memory: {0}, only {1}% of it on the GPU, which makes it slow. A smaller context length needs less.", gigabytes(size), onGpu) : vscode.l10n.t("In memory: {0}, without the GPU", gigabytes(size)),
		...(contextLength ? [vscode.l10n.t("sees {0} tokens", contextLength.toLocaleString('en'))] : []),
		// Ollama writes a date in the far future for a model that stays.
		minutes > 60 * 24 * 365 ? vscode.l10n.t("stays until it is unloaded") : vscode.l10n.t("unloads in {0} min without a question", minutes),
	].join(' · ');
}
