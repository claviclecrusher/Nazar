/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { addressesToTry, addressId, ModelServer, parseAddress, ServerAddress, ServerKind, ServerModel, serverNames } from './modelServers';
import { RunOptions } from './ollama';
import { ownBaseUrl } from './ownOllama';
import { runsOnServer } from './place';

/** The connections a model can come from. */
export type Provider = 'claude' | 'openai' | 'local' | 'connector';

export const providers: readonly Provider[] = ['claude', 'openai', 'local', 'connector'];

export const providerNames: Record<Provider, string> = { claude: 'Claude', openai: 'OpenAI', local: 'Local', connector: 'Connector' };

/** What a model is picked for. The choice is remembered per purpose. */
export type Purpose = 'chat' | 'edit' | 'completion';

const purposes: readonly Purpose[] = ['chat', 'edit', 'completion'];

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** A model the user can pick: one model of one connection. */
export interface ModelChoice {
	/**
	 * `provider:model`, or `local@address:model` for another local server than the one at `aiAssist.local.baseUrl`. The
	 * Ollama that Nazar installed is `local@nazar:model`: its port is another one on every server, and there the one of
	 * this server can belong to somebody else.
	 */
	readonly id: string;
	readonly provider: Provider;
	readonly model: string;
	readonly label: string;
	/** The server that has the model, for the local ones. */
	readonly server?: Pick<ModelServer, 'baseUrl' | 'kind' | 'isGiven'>;
	/** A local server hands what it is asked to another computer, such as the cloud of Ollama. */
	readonly isRemote?: boolean;
}

/** A resolved model with what is needed to call it. */
export interface ModelPick extends ModelChoice {
	/** The stored API key, if any. */
	readonly key: string | undefined;
	/** Base address, for the local connection and the Connector. */
	readonly baseUrl: string | undefined;
	readonly effort: Effort;
	/** The program that runs the model, for the local ones. */
	readonly kind?: ServerKind;
	/** How Ollama is to run it. */
	readonly run?: RunOptions;
}

export const secretName = (provider: Provider) => `aiAssist.key.${provider}`;
/** The key of a local server that was added to the one at `aiAssist.local.baseUrl`. */
export const serverSecretName = (baseUrl: string) => `aiAssist.key.local@${addressId(baseUrl)}`;
const connectorModelsName = 'aiAssist.connector.models';
const rememberedName = (purpose: Purpose) => `aiAssist.model.${purpose}`;

/** The parts of the id of a Claude model: "opus" and "5.6" for `claude-opus-5-6`. */
function claudeModel(model: string): { readonly family: string; readonly version: string } | undefined {
	const match = /^claude-(?<family>[a-z]+)-(?<major>\d{1,2})(?:-(?<minor>\d{1,2}))?$/.exec(model);
	if (!match?.groups) {
		return undefined;
	}
	const { family, major, minor } = match.groups;
	return { family, version: minor ? `${major}.${minor}` : major };
}

/**
 * The name shown for a model: "Claude Opus 5.6" for `claude-opus-5-6`, "cn-opus-5.6" for the Connector's
 * `connector-opus` that stands for it, else the provider and the id.
 */
function modelLabel(provider: Provider, model: string, resolved?: string): string {
	if (provider === 'connector') {
		const claude = claudeModel((resolved ?? '').replace(/-\d{8}$/, ''));
		return claude ? `cn-${claude.family}-${claude.version}` : `cn-${model.replace(/^connector-/, '')}`;
	}
	const claude = provider === 'claude' ? claudeModel(model) : undefined;
	if (claude) {
		return `Claude ${claude.family[0].toUpperCase()}${claude.family.slice(1)} ${claude.version}`;
	}
	// Over SSH the models are on the server, and not on the computer that the user sits at.
	return `${provider === 'local' && runsOnServer() ? vscode.l10n.t("Server") : providerNames[provider]} · ${model}`;
}

/** The server and the model of the id of a local model, the server only when it is not the one at `aiAssist.local.baseUrl`. */
function localModel(id: string): { readonly baseUrl?: string; readonly model: string } | undefined {
	const match = /^local(?:@(?<baseUrl>nazar|https?:\/\/[^/]+(?:\/[^:]*)?))?:(?<model>.+)$/.exec(id);
	return match?.groups && { baseUrl: match.groups.baseUrl === 'nazar' ? ownBaseUrl : match.groups.baseUrl, model: match.groups.model };
}

/** Settings, stored API keys and the list of models on offer. */
export class Settings {

	/** What the Connector offers, asked for at most once a minute. */
	private connectorModels: { readonly at: number; readonly baseUrl: string; readonly models: Promise<ServerModel[]> } | undefined;
	private localServers: { readonly at: number; readonly servers: Promise<ModelServer[]> } | undefined;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly listServerModels: (baseUrl: string, key: string | undefined) => Promise<ServerModel[]>,
		private readonly hasClaudeCredentials: () => Promise<boolean>,
		private readonly findServers: (addresses: readonly ServerAddress[]) => Promise<ModelServer[]>,
	) { }

	private get config(): vscode.WorkspaceConfiguration {
		return vscode.workspace.getConfiguration('aiAssist');
	}

	get effort(): Effort {
		return this.config.get<Effort>('claude.effort', 'medium');
	}

	get maxToolRounds(): number {
		return Math.max(1, this.config.get<number>('chat.maxToolRounds', 30));
	}

	/** What the user wants in all projects. */
	get globalRules(): string {
		return this.config.get<string>('rules', '').trim();
	}

	get completionEnabled(): boolean {
		return this.config.get<boolean>('completion.enabled', false);
	}

	setCompletionEnabled(enabled: boolean): Thenable<void> {
		return this.config.update('completion.enabled', enabled, vscode.ConfigurationTarget.Global);
	}

	/** The model for the summaries in the symbol map, or '' when none was chosen. */
	get summaryModel(): string {
		return this.config.get<string>('summary.model', '').trim();
	}

	setSummaryModel(choiceId: string): Thenable<void> {
		return this.config.update('summary.model', choiceId, vscode.ConfigurationTarget.Global);
	}

	/** Whether summaries follow the code by themselves. */
	get summaryAutoUpdate(): boolean {
		return this.config.get<boolean>('summary.autoUpdate', false);
	}

	setSummaryAutoUpdate(enabled: boolean): Thenable<void> {
		return this.config.update('summary.autoUpdate', enabled, vscode.ConfigurationTarget.Global);
	}

	/** How much of a function has to be different before its summary is written again by itself, from 0 to 1. */
	get summaryChangedPart(): number {
		return Math.min(100, Math.max(0, this.config.get<number>('summary.changedPercent', 20))) / 100;
	}

	get localBaseUrl(): string {
		return this.config.get<string>('local.baseUrl', 'http://localhost:11434/v1').trim();
	}

	/** The addresses of further local servers. */
	get addedServers(): string[] {
		return this.config.get<string[]>('local.servers', []).map(address => parseAddress(String(address))).filter(address => address !== undefined);
	}

	async addServer(baseUrl: string, key: string): Promise<void> {
		if (key) {
			await this.context.secrets.store(serverSecretName(baseUrl), key);
		} else {
			await this.context.secrets.delete(serverSecretName(baseUrl));
		}
		const others = this.addedServers.filter(other => addressId(other) !== addressId(baseUrl));
		await this.config.update('local.servers', [...others, baseUrl], vscode.ConfigurationTarget.Global);
	}

	async removeServer(baseUrl: string): Promise<void> {
		await this.context.secrets.delete(serverSecretName(baseUrl));
		await this.config.update('local.servers', this.addedServers.filter(other => addressId(other) !== addressId(baseUrl)), vscode.ConfigurationTarget.Global);
		this.refresh();
		for (const purpose of purposes) {
			const remembered = localModel(this.context.globalState.get<string>(rememberedName(purpose), ''))?.baseUrl;
			const other = remembered === baseUrl ? await this.current(purpose) : undefined;
			if (other) {
				// Or the model of the removed address would be back in the menu as soon as the other one does not answer.
				await this.remember(purpose, other);
			}
		}
	}

	/** How Ollama runs the models. */
	get run(): RunOptions {
		return {
			// Less than a minute would unload the model between two steps of the same answer.
			unloadAfter: Math.max(1, this.config.get<number>('local.unloadAfterMinutes', 15)),
			contextLength: Math.max(0, Math.round(this.config.get<number>('local.contextLength', 64_000))),
			effort: this.config.get<string>('local.effort', '').trim(),
		};
	}

	get connectorBaseUrl(): string {
		return this.config.get<string>('connector.baseUrl', 'http://localhost:8787/v1').trim();
	}

	setConnectorBaseUrl(baseUrl: string): Thenable<void> {
		return this.config.update('connector.baseUrl', baseUrl, vscode.ConfigurationTarget.Global);
	}

	/** The address of `provider`, for those that do not have a fixed one. */
	baseUrl(provider: Provider): string | undefined {
		return provider === 'local' ? this.localBaseUrl : provider === 'connector' ? this.connectorBaseUrl : undefined;
	}

	key(provider: Provider): Thenable<string | undefined> {
		return this.context.secrets.get(secretName(provider));
	}

	async setKey(provider: Provider, key: string): Promise<void> {
		if (key) {
			await this.context.secrets.store(secretName(provider), key);
		} else {
			await this.context.secrets.delete(secretName(provider));
		}
	}

	/** Whether the settings name models of `provider`. */
	hasModels(provider: Provider): boolean {
		return this.configured(provider).length > 0;
	}

	setModels(provider: Provider, models: readonly string[]): Thenable<void> {
		return this.config.update(`${provider}.models`, models, vscode.ConfigurationTarget.Global);
	}

	/** The provider that needs a key before the chat can start, if any. */
	async missingKey(): Promise<Provider | undefined> {
		const [choices, key] = await Promise.all([this.choices(), this.key('claude')]);
		return choices.length && this.preferred('chat', choices).provider === 'claude' && !key && !await this.hasClaudeCredentials() ? 'claude' : undefined;
	}

	private configured(provider: Provider): string[] {
		const models = this.config.get<string[]>(`${provider}.models`, []);
		return models.map(model => String(model).trim()).filter(model => model.length > 0);
	}

	/** The model servers where AI Assist runs, and those at the addresses in the settings (looked for at most once a minute). */
	servers(): Promise<ModelServer[]> {
		if (!this.localServers || Date.now() - this.localServers.at >= 60_000) {
			const look = this.localServers = { at: Date.now(), servers: this.serverAddresses().then(addresses => this.findServers(addresses)) };
			look.servers.then(servers => {
				if (!servers.some(({ problem }) => !problem) && this.localServers === look) {
					// The one that is started next has to be known at once: without its kind Ollama would not be told when to unload the model.
					this.localServers = undefined;
				}
			}, () => undefined);
		}
		return this.localServers.servers;
	}

	private async serverAddresses(): Promise<ServerAddress[]> {
		const baseUrl = this.localBaseUrl;
		const { addedServers } = this;
		const [key, ...keys] = await Promise.all([this.key('local'), ...addedServers.map(address => this.context.secrets.get(serverSecretName(address)))]);
		const isDefault = baseUrl === this.config.inspect<string>('local.baseUrl')?.defaultValue;
		return addressesToTry([
			// Without an address the client would send the code to OpenAI.
			...(baseUrl ? [{ baseUrl, key, isGiven: !isDefault }] : []),
			...addedServers.map((baseUrl, index): ServerAddress => ({ baseUrl, key: keys[index], isGiven: true })),
		], this.config.get<boolean>('local.discover', true));
	}

	/** Whether `server` is the one at `aiAssist.local.baseUrl`. */
	private isFirst({ baseUrl }: Pick<ModelServer, 'baseUrl'>): boolean {
		return baseUrl === this.localBaseUrl;
	}

	/** The id of a model of a local server. */
	localId(server: Pick<ModelServer, 'baseUrl'>, model: string): string {
		return `local${this.isFirst(server) ? '' : `@${server.baseUrl === ownBaseUrl ? 'nazar' : server.baseUrl}`}:${model}`;
	}

	/** Models of the local servers: what they report, or for the first one those in the settings. */
	private async local(): Promise<ModelChoice[]> {
		const servers = await this.servers();
		const configured = this.localBaseUrl ? this.configured('local') : [];
		const serverAt = (baseUrl: string) => servers.find(server => server.baseUrl === baseUrl) ?? { baseUrl, kind: 'other' as const, isGiven: true };
		const first = serverAt(this.localBaseUrl);
		const found = [
			...configured.map(model => ({ server: first, model, isRemote: false })),
			...servers.filter(server => !configured.length || !this.isFirst(server)).flatMap(server => server.models.map(({ id }) => ({ server, model: id, isRemote: !!server.details?.some(({ name, isRemote }) => isRemote && name === id) }))),
		];
		if (found.every(({ isRemote }) => isRemote)) {
			// None that run here are offered. Those in use stay, or the chat would send the code to another provider.
			for (const id of new Set([...purposes.map(purpose => this.context.globalState.get<string>(rememberedName(purpose), '')), this.summaryModel])) {
				const { baseUrl = this.localBaseUrl, model } = localModel(id) ?? {};
				if (model && baseUrl && !found.some(other => other.model === model && other.server.baseUrl === baseUrl)) {
					found.push({ server: serverAt(baseUrl), model, isRemote: false });
				}
			}
		}
		return found.map(({ server, model, isRemote }) => {
			const isTwice = found.some(other => other.model === model && other.server.baseUrl !== server.baseUrl);
			const notes = [...(isTwice ? [`${serverNames[server.kind]}, ${URL.parse(server.baseUrl)?.host}`] : []), ...(isRemote ? [vscode.l10n.t("runs in the cloud")] : [])];
			return { id: this.localId(server, model), provider: 'local', model, server, isRemote, label: `${modelLabel('local', model)}${notes.length ? ` (${notes.join(', ')})` : ''}` };
		});
	}

	/**
	 * Models the Connector reports. While it does not answer, the ones it reported last stay on offer: without
	 * them the chat would go on with a model that costs money.
	 */
	private async connector(): Promise<ServerModel[]> {
		const baseUrl = this.connectorBaseUrl;
		const key = await this.key('connector');
		if (!baseUrl || !key) {
			return [];
		}
		if (this.connectorModels?.baseUrl !== baseUrl || Date.now() - this.connectorModels.at >= 60_000) {
			// Earlier versions remembered the ids only.
			const known = this.context.globalState.get<(string | ServerModel)[]>(connectorModelsName, []).map(model => typeof model === 'string' ? { id: model } : model);
			this.connectorModels = {
				at: Date.now(),
				baseUrl,
				models: this.listServerModels(baseUrl, key).then(async models => {
					await this.context.globalState.update(connectorModelsName, models);
					return models;
				}, () => known),
			};
		}
		return this.connectorModels.models;
	}

	/** Every model of every connection that can be used. */
	async choices(): Promise<ModelChoice[]> {
		const out: ModelChoice[] = [];
		const add = (provider: Provider, models: string[]) => {
			for (const model of models) {
				out.push({ id: `${provider}:${model}`, provider, model, label: modelLabel(provider, model) });
			}
		};
		// Each key comes from the computer of the user: over SSH, asking for one after the other takes a round trip each.
		const [openaiKey, local, connector] = await Promise.all([this.key('openai'), this.local(), this.connector()]);
		add('claude', this.configured('claude'));
		if (openaiKey) {
			add('openai', this.configured('openai'));
		}
		out.push(...local);
		for (const { id, resolved } of connector) {
			out.push({ id: `connector:${id}`, provider: 'connector', model: id, label: modelLabel('connector', id, resolved) });
		}
		return out;
	}

	/** The model to use for `purpose`: the one asked for, else the one used last, else the first on offer. */
	async resolve(purpose: Purpose, choiceId?: string): Promise<ModelPick> {
		const choices = await this.choices();
		if (!choices.length) {
			throw new Error(vscode.l10n.t("No AI model is configured. Add one in the AI Assist settings."));
		}
		return this.pick(choices.find(c => c.id === choiceId) ?? this.preferred(purpose, choices));
	}

	/** The model for the chat, which shows `shown` as the picked one. Another gets the code only once the chat shows that one, or the user picked it. */
	async resolveShown(shown: ModelChoice | undefined): Promise<ModelPick> {
		const pick = await this.resolve('chat');
		if (shown && pick.id !== shown.id && pick.id !== this.context.globalState.get<string>(rememberedName('chat'))) {
			this.refresh();
			throw new Error(vscode.l10n.t("{0} is not there any more, so nothing was sent. The model below is another one now: try again to ask that one, or pick the one you want.", shown.label));
		}
		return pick;
	}

	/** The model for summaries and recommendations. Never another than the chosen one, which could cost money. */
	async resolveSummaryModel(): Promise<ModelPick> {
		const id = this.summaryModel;
		const choice = (await this.choices()).find(c => c.id === id);
		if (!choice) {
			throw new Error(vscode.l10n.t("The model for summaries is not available: {0}", id));
		}
		return this.pick(choice);
	}

	private async pick(choice: ModelChoice): Promise<ModelPick> {
		const { server } = choice;
		return {
			...choice,
			// A key goes to the address that it was entered for, and never to a server that was only found.
			key: await (server && !this.isFirst(server) ? this.context.secrets.get(serverSecretName(server.baseUrl)) : this.key(choice.provider)),
			baseUrl: server?.baseUrl ?? this.baseUrl(choice.provider),
			effort: this.effort,
			...(server ? { kind: server.kind, run: this.run } : {}),
		};
	}

	/** The id of the model `resolve` would return for `purpose`, or undefined when none is on offer. */
	async current(purpose: Purpose): Promise<string | undefined> {
		const choices = await this.choices();
		return choices.length ? this.preferred(purpose, choices).id : undefined;
	}

	private preferred(purpose: Purpose, choices: readonly ModelChoice[]): ModelChoice {
		const remembered = this.context.globalState.get<string>(rememberedName(purpose));
		// A model that is not where its server is gets the code only when it was picked.
		const others = choices.filter(c => !c.isRemote);
		return choices.find(c => c.id === remembered)
			// Another one of the same connection when that one is gone: another connection can cost money, and gets the code.
			?? others.find(c => remembered && c.server && localModel(remembered) && localModel(remembered)?.baseUrl === localModel(c.id)?.baseUrl)
			?? others.find(c => remembered?.startsWith(`${c.provider}:`) || (c.server && remembered && localModel(remembered)))
			// A completion has to be there before the user has typed it, and there are many of them.
			?? (purpose === 'completion' ? others.find(c => /haiku/.test(c.model)) : undefined)
			?? others[0] ?? choices[0];
	}

	remember(purpose: Purpose, choiceId: string): Thenable<void> {
		return this.context.globalState.update(rememberedName(purpose), choiceId);
	}

	/** Forgets the cached model lists of the local server and the Connector. */
	refresh(): void {
		this.connectorModels = undefined;
		this.localServers = undefined;
	}
}
