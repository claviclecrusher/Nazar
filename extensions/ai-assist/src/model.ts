/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import Anthropic from '@anthropic-ai/sdk';
import { loadConfig } from '@anthropic-ai/sdk/lib/credentials';
import OpenAI from 'openai';
import * as vscode from 'vscode';
import { runsOnServer } from './place';
import { ServerModel } from './modelServers';
import { AnswerPiece, Message, Ollama } from './ollama';
import { ModelPick, Provider, providerNames } from './settings';
import { ServerConnectionError, ServerError, wellFormed } from './serverRequest';
import { ThoughtFilter, withoutThoughts } from './thoughts';

// Calls to the models: a one-shot completion (inline edit) and the tool loop of the chat.
// Claude goes through the Anthropic SDK; OpenAI, the local server and the Connector through the OpenAI SDK.

/** JSON schema of a tool input: an object with plain values, and lists of objects that have only texts. */
export interface ToolSchema {
	readonly type: 'object';
	readonly properties: Record<string, { readonly type: 'string' | 'integer' | 'boolean'; readonly description: string } | {
		readonly type: 'array';
		readonly description: string;
		readonly items: { readonly type: 'object'; readonly properties: Record<string, { readonly type: 'string'; readonly description: string }>; readonly required: readonly string[]; readonly additionalProperties: false };
	}>;
	readonly required: readonly string[];
	readonly additionalProperties: false;
}

export interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly input_schema: ToolSchema;
}

/** Input of a tool call after it passed `checkInput`. */
export type ToolInput = Record<string, string | number | boolean | readonly Record<string, string>[] | undefined>;

export interface ToolOutcome {
	readonly ok: boolean;
	/** The file it is about, when the call did not say so. */
	readonly path?: string;
	readonly text: string;
}

/** A picture the user attached, base64 encoded. */
export interface ChatImage {
	readonly mediaType: ImageType;
	readonly data: string;
}

export const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageType = typeof imageTypes[number];

export interface ChatTurn {
	readonly role: 'user' | 'assistant';
	readonly content: string;
	/** User turns only. */
	readonly images?: readonly ChatImage[];
}

export interface LoopRequest {
	readonly pick: ModelPick;
	/** Instructions: the same for every request. */
	readonly system: string;
	/** Description of the workspace: changes rarely, cached after the instructions. */
	readonly workspace: string;
	readonly turns: readonly ChatTurn[];
	/** The tools for the next round. They change with the mode. */
	tools(): readonly ToolDefinition[];
	readonly maxRounds: number;
	/** Runs a tool call whose input passed `checkInput`. */
	runTool(name: string, input: ToolInput): Promise<ToolOutcome>;
	/** What the user wrote while the model was working, if anything. Asked for between two rounds. */
	takeMessage(): ChatTurn | undefined;
	/** What else the model has to know before it goes on. Asked for after `takeMessage`. */
	takeNote(): string | undefined;
	onText(delta: string): void;
	/** A remark of the model between tool calls about what it is doing, piece by piece. */
	onProgress(delta: string): void;
	onStatus(text: string): void;
	onNotice(text: string): void;
	/** The size of the conversation as the model just saw it. */
	onUsage(contextTokens: number): void;
}

/** Models that take a server-side fallback when a safety classifier declines the request. */
const fallbackModels = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;
/** Models that hand over their remarks between tool calls when asked to (`thinking.display: "updates"`). */
const progressModels = /^claude-(fable-5(-[12])?|mythos-5(-[12])?|opus-5-[56]|sonnet-5-[56])$/;
/** Models that take an effort level. */
const effortModels = /^claude-(fable|mythos|opus-5|opus-4-[5-8]|sonnet-5|sonnet-4-6|haiku-5)/;

class QuietError extends Error { }

class NoKeyError extends Error {
	constructor(readonly provider: Provider) {
		super();
	}
}

const fetchWellFormed: typeof fetch = (input, init) => fetch(input, typeof init?.body === 'string' ? { ...init, body: wellFormed(init.body) } : init);

function anthropicClient(pick: ModelPick): Anthropic {
	// Without a stored key the SDK finds its own credentials (environment, `ant auth login`).
	return new Anthropic({ ...(pick.key ? { apiKey: pick.key } : {}), fetch: fetchWellFormed });
}

function openaiClient(pick: ModelPick): OpenAI {
	if (pick.provider !== 'local' && !pick.key) {
		throw new NoKeyError(pick.provider);
	}
	return new OpenAI({
		apiKey: pick.key || 'local',
		fetch: fetchWellFormed,
		...(pick.baseUrl ? { baseURL: pick.baseUrl } : {}),
		// The Connector takes a tab in a tool input for a broken LaTeX command unless told otherwise.
		...(pick.provider === 'connector' ? { defaultHeaders: { 'X-Connector-Allow-Tabs': '1' } } : {}),
	});
}

/** The Connector runs Claude and takes its effort, but under the name OpenAI has for it. */
function connectorEffort(pick: ModelPick, effort = pick.effort): { reasoning_effort?: ModelPick['effort'] } {
	return pick.provider === 'connector' ? { reasoning_effort: effort } : {};
}

/** How long LM Studio keeps a model in memory after the last request, in seconds. The client does not know the field. */
function lmStudioTtl(pick: ModelPick): object {
	return pick.kind === 'lmstudio' && pick.run ? { ttl: pick.run.unloadAfter * 60 } : {};
}

function claudeOptions(pick: ModelPick): { output_config?: { effort: ModelPick['effort'] }; betas?: string[]; fallbacks?: 'default' } {
	return {
		...(effortModels.test(pick.model) ? { output_config: { effort: pick.effort } } : {}),
		// A declined request is run again on a fallback model inside the same call.
		...(fallbackModels.test(pick.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
	};
}

/** Runs `run` with an abort signal that follows `token`. */
async function withSignal<T>(token: vscode.CancellationToken, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	if (token.isCancellationRequested) {
		controller.abort();
	}
	const subscription = token.onCancellationRequested(() => controller.abort());
	try {
		return await run(controller.signal);
	} finally {
		subscription.dispose();
	}
}

function tooLong(): string {
	return vscode.l10n.t("The conversation is too long for the model. Start a new chat.");
}

const isTooLong = /prompt is too long|context[_ ](?:length|window|size)|maximum context/i;

/** What can be done about a problem. */
export type ProblemKind = 'noKey' | 'badKey' | 'unreachable' | 'noModel' | 'other';

export interface Problem {
	readonly kind: ProblemKind;
	readonly message: string;
}

/** An error as the user gets to see it. `provider` is the one that was asked, where that is known. */
export function describeProblem(err: unknown, provider: Provider | undefined = err instanceof Anthropic.APIError ? 'claude' : undefined): Problem {
	const name = provider === 'local' ? vscode.l10n.t("The model server") : provider ? providerNames[provider] : vscode.l10n.t("The AI service");
	if (isCancellation(err)) {
		return { kind: 'other', message: vscode.l10n.t("Cancelled.") };
	}
	if (err instanceof NoKeyError || (err instanceof Error && /Could not resolve authentication|apiKey|authToken/i.test(err.message) && !(err instanceof Anthropic.APIError))) {
		return { kind: 'noKey', message: vscode.l10n.t("There is no {0} API key yet. Add one with \"AI Assist: Set API Key…\".", err instanceof NoKeyError ? providerNames[err.provider] : provider === 'openai' ? providerNames.openai : providerNames.claude) };
	}
	if (err instanceof Anthropic.AuthenticationError || err instanceof OpenAI.AuthenticationError || (err instanceof ServerError && err.status === 401)) {
		return { kind: 'badKey', message: vscode.l10n.t("{0} did not accept the API key. Change it with \"AI Assist: Set API Key…\".", name) };
	}
	if (provider === 'connector' && err instanceof OpenAI.RateLimitError) {
		// The limit of a subscription can last for hours. Its message says until when.
		return { kind: 'other', message: vscode.l10n.t("{0} allows no more requests at the moment: {1}", name, err.message.replace(/^429 /, '').slice(0, 500)) };
	}
	// OpenAI answers the same when the money is used up, and waiting does not help then. Its message says it.
	if (err instanceof Anthropic.RateLimitError || (err instanceof OpenAI.RateLimitError && err.code !== 'insufficient_quota')) {
		return { kind: 'other', message: vscode.l10n.t("{0} allows no more requests at the moment. Try again in a minute.", name) };
	}
	if (err instanceof Anthropic.NotFoundError || err instanceof OpenAI.NotFoundError || (err instanceof ServerError && err.status === 404)) {
		return { kind: 'noModel', message: vscode.l10n.t("{0} does not know this model. Pick another one below, or correct the list of models in the settings.", name) };
	}
	// `terminated` is what an answer ends with that was cut off in the middle.
	if (err instanceof Anthropic.APIConnectionError || err instanceof OpenAI.APIConnectionError || err instanceof ServerConnectionError || (err instanceof TypeError && err.message === 'terminated')) {
		if (provider === 'local') {
			return { kind: 'unreachable', message: runsOnServer() ? vscode.l10n.t("No local model server answers. AI Assist runs on the SSH server, so \"localhost\" in the address means that server.") : vscode.l10n.t("No local model server answers. Check that it is running.") };
		}
		if (provider === 'connector') {
			return { kind: 'unreachable', message: runsOnServer() ? vscode.l10n.t("The Connector does not answer. AI Assist runs on the SSH server, so that server has to reach the address of the Connector, and \"localhost\" in it means that server.") : vscode.l10n.t("The Connector does not answer. Check that it is running, and its address in \"AI Assist: Manage API Keys\".") };
		}
		return {
			kind: 'unreachable',
			message: runsOnServer()
				? vscode.l10n.t("The SSH server cannot reach {0}. AI Assist runs there, so that server needs internet access. Without it, AI Assist can run on your computer.", provider ? name : vscode.l10n.t("the AI service"))
				: vscode.l10n.t("Could not reach {0}. Check your internet connection.", provider ? name : vscode.l10n.t("the AI service")),
		};
	}
	const message = err instanceof Error ? err.message : String(err);
	if (err instanceof ServerError && (err.status === 413 || isTooLong.test(message))) {
		return { kind: 'other', message: vscode.l10n.t("The conversation is too long for the model. Start a new chat, or raise \"aiAssist.local.contextLength\" in the settings if the GPU has memory left.") };
	}
	if (provider === 'local' && /does not support tools/.test(message)) {
		return { kind: 'noModel', message: vscode.l10n.t("This model cannot use tools, and the chat reads and changes files with them. Pick another one below. It still works for inline edits and summaries.") };
	}
	if ((err instanceof Anthropic.APIError || err instanceof OpenAI.APIError) && (err.status === 413 || isTooLong.test(message))) {
		return { kind: 'other', message: tooLong() };
	}
	return { kind: 'other', message: message.slice(0, 500) };
}

/** An error message for the user. */
export function friendly(err: unknown): string {
	return describeProblem(err).message;
}

export function isCancellation(err: unknown): boolean {
	return err instanceof Anthropic.APIUserAbortError || err instanceof OpenAI.APIUserAbortError || (err instanceof Error && err.name === 'AbortError');
}

/** The models an OpenAI-compatible server reports. */
export async function listModels(baseUrl: string, key: string | undefined): Promise<ServerModel[]> {
	if (!baseUrl) {
		// The client would take the one of OpenAI, and send the key there.
		throw new Error(vscode.l10n.t("There is no address in the settings."));
	}
	const client = new OpenAI({ apiKey: key || 'local', baseURL: baseUrl, timeout: 3000, maxRetries: 0 });
	const out: ServerModel[] = [];
	for await (const model of client.models.list()) {
		const { id, resolved_model: resolved }: OpenAI.Model & { readonly resolved_model?: string } = model;
		out.push({ id, resolved });
	}
	return out.sort((a, b) => a.id < b.id ? -1 : 1);
}

/** The models `provider` offers with `key`, for Claude without one with the credentials the SDK finds. Costs nothing and fails when the key is not accepted. */
export async function listProviderModels(provider: Provider, key: string | undefined, baseUrl: string | undefined): Promise<string[]> {
	const options = { ...(key ? { apiKey: key } : {}), timeout: 10_000, maxRetries: 0 };
	if (provider === 'claude') {
		return (await new Anthropic(options).models.list()).data.map(model => model.id);
	}
	if (baseUrl !== undefined) {
		return (await listModels(baseUrl, key)).map(model => model.id);
	}
	const models = (await new OpenAI(options).models.list()).data;
	return models.sort((a, b) => b.created - a.created).map(model => model.id);
}

const standardAddresses = { claude: 'https://api.anthropic.com', openai: 'https://api.openai.com/v1' };

/** Where the keys of `provider` go when the environment sends them elsewhere than to the provider itself. */
export function addressFromEnvironment(provider: Provider): { readonly address: string; readonly variable: string } | undefined {
	if (provider !== 'claude' && provider !== 'openai') {
		return undefined;
	}
	// The client knows best which address it uses.
	const { baseURL } = provider === 'claude' ? new Anthropic({ apiKey: 'none' }) : new OpenAI({ apiKey: 'none' });
	return baseURL.replace(/\/+$/, '') === standardAddresses[provider] ? undefined : {
		// Without a password that is part of it.
		address: baseURL.replace(/\/\/[^/]*@/, '//'),
		variable: provider === 'claude' ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL',
	};
}

/** Whether the Anthropic SDK finds credentials of its own where the extension runs. */
export async function hasClaudeCredentials(): Promise<boolean> {
	return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) || !!await loadConfig().catch(() => null);
}

function answerOf({ provider }: ModelPick, content: string | null | undefined): string {
	return provider === 'local' ? withoutThoughts(content ?? '') : content ?? '';
}

function ollama(pick: ModelPick): Ollama | undefined {
	return pick.kind === 'ollama' && pick.baseUrl ? new Ollama(pick.baseUrl, pick.key) : undefined;
}

const defaultRun = { unloadAfter: 15, contextLength: 0, effort: '' };

/** A whole answer of Ollama, for a request without tools. */
async function ollamaAnswer(server: Ollama, pick: ModelPick, system: string, user: string, signal: AbortSignal, quick?: number): Promise<{ readonly text: string; readonly cutOff: boolean }> {
	let text = '';
	let cutOff = false;
	for await (const { choices: [{ delta, finish_reason }] } of server.chat(pick.model, [{ role: 'system', content: system }, { role: 'user', content: user }], [], pick.run ?? defaultRun, signal, quick)) {
		text += delta.content ?? '';
		cutOff = finish_reason === 'length';
	}
	return { text: answerOf(pick, text), cutOff };
}

/** One request, one answer, no tools. */
export function complete(pick: ModelPick, system: string, user: string, token: vscode.CancellationToken): Promise<string> {
	return withSignal(token, async signal => {
		if (pick.provider === 'claude') {
			const stream = anthropicClient(pick).beta.messages.stream({
				model: pick.model,
				max_tokens: 64000,
				system,
				messages: [{ role: 'user', content: user }],
				...claudeOptions(pick),
			}, { signal });
			const final = await stream.finalMessage();
			if (final.stop_reason === 'refusal') {
				throw new QuietError(vscode.l10n.t("The model declined this request."));
			}
			if (final.stop_reason === 'max_tokens') {
				throw new QuietError(vscode.l10n.t("The answer was cut off (too long). Try a shorter selection."));
			}
			return final.content.map(block => block.type === 'text' ? block.text : '').join('');
		}
		const server = ollama(pick);
		if (server) {
			const { text, cutOff } = await ollamaAnswer(server, pick, system, user, signal);
			if (cutOff) {
				throw new QuietError(vscode.l10n.t("The answer was cut off (too long). Try a shorter selection."));
			}
			return text;
		}
		const response = await openaiClient(pick).chat.completions.create({
			model: pick.model,
			messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
			...connectorEffort(pick),
			...lmStudioTtl(pick),
		}, { signal });
		const choice = response.choices[0];
		if (!choice?.message) {
			throw new QuietError(vscode.l10n.t("The model returned no answer."));
		}
		if (choice.finish_reason === 'length') {
			throw new QuietError(vscode.l10n.t("The answer was cut off (too long). Try a shorter selection."));
		}
		return answerOf(pick, choice.message.content);
	});
}

/** Longest completion while typing. Anything longer is slow and rarely what was wanted. */
const maxCompletionTokens = 256;

/**
 * One request for a completion while the user types: a short answer, without retries, with as little
 * thinking as the model allows. `cutOff` tells that the answer ended at the length limit.
 */
export function completeCode(pick: ModelPick, system: string, user: string, token: vscode.CancellationToken): Promise<{ readonly text: string; readonly cutOff: boolean }> {
	return withSignal(token, async signal => {
		const options = { signal, maxRetries: 0, timeout: 15_000 };
		if (pick.provider === 'claude') {
			const canSkipThinking = /^claude-haiku-5/.test(pick.model);
			const answer = await anthropicClient(pick).messages.create({
				model: pick.model,
				// Models that always think spend some of the limit on that.
				max_tokens: canSkipThinking || !effortModels.test(pick.model) ? maxCompletionTokens : maxCompletionTokens + 1024,
				system,
				messages: [{ role: 'user', content: user }],
				...(canSkipThinking ? { thinking: { type: 'disabled' as const } } : {}),
				...(effortModels.test(pick.model) ? { output_config: { effort: 'low' as const } } : {}),
			}, options);
			return {
				text: answer.stop_reason === 'refusal' ? '' : answer.content.map(block => block.type === 'text' ? block.text : '').join(''),
				cutOff: answer.stop_reason === 'max_tokens',
			};
		}
		const server = ollama(pick);
		if (server) {
			if (!await server.isReady(pick.model, pick.run ?? defaultRun, signal)) {
				return { text: '', cutOff: false };
			}
			// Also a model that cannot stop thinking needs room for the answer.
			return ollamaAnswer(server, pick, system, user, AbortSignal.any([signal, AbortSignal.timeout(options.timeout)]), maxCompletionTokens + 1024);
		}
		const answer = await openaiClient(pick).chat.completions.create({
			model: pick.model,
			messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
			// Newer OpenAI models take only the new name of the limit, some local servers only the old one.
			...(pick.provider === 'openai' ? { max_completion_tokens: maxCompletionTokens + 1024 } : { max_tokens: maxCompletionTokens }),
			...connectorEffort(pick, 'low'),
		}, options);
		const choice = answer.choices[0];
		return { text: answerOf(pick, choice?.message?.content), cutOff: choice?.finish_reason === 'length' };
	});
}

/** Checks a tool input against its schema. Returns the problem, or undefined when it is valid. */
export function checkInput(definition: ToolDefinition, input: unknown): string | undefined {
	if (typeof input !== 'object' || input === null || Array.isArray(input)) {
		return 'input must be an object';
	}
	const values = input as Record<string, unknown>;
	for (const name of definition.input_schema.required) {
		// The model would have to write the whole edit again only to say why it made it.
		if ((values[name] === undefined || values[name] === null) && name !== 'reason') {
			return `missing "${name}"`;
		}
	}
	for (const [name, value] of Object.entries(values)) {
		const property = definition.input_schema.properties[name];
		if (!property) {
			return `unknown field "${name}"`;
		}
		if (value === undefined || value === null) {
			continue;
		}
		if (property.type === 'array') {
			const { items } = property;
			const isItem = (item: unknown) => typeof item === 'object' && item !== null
				&& items.required.every(field => Object.hasOwn(item, field))
				&& Object.entries(item).every(([field, text]) => items.properties[field] && typeof text === 'string');
			if (!Array.isArray(value) || !value.every(isItem)) {
				return `"${name}" must be a list of objects with the texts ${Object.keys(items.properties).map(field => `"${field}"`).join(', ')}`;
			}
			continue;
		}
		const ok = property.type === 'integer' ? Number.isInteger(value) : typeof value === property.type;
		if (!ok) {
			return `"${name}" must be ${property.type === 'integer' ? 'an integer' : `a ${property.type}`}`;
		}
	}
	return undefined;
}

function claudeContent(turn: ChatTurn): string | Anthropic.Beta.BetaContentBlockParam[] {
	return turn.images?.length ? [
		...turn.images.map(image => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: image.mediaType, data: image.data } })),
		{ type: 'text', text: turn.content },
	] : turn.content;
}

function openaiUserContent(turn: ChatTurn): string | OpenAI.Chat.Completions.ChatCompletionContentPart[] {
	return turn.images?.length ? [
		...turn.images.map(image => ({ type: 'image_url' as const, image_url: { url: `data:${image.mediaType};base64,${image.data}` } })),
		{ type: 'text', text: turn.content },
	] : turn.content;
}

async function callTool(request: LoopRequest, name: string, input: unknown): Promise<ToolOutcome> {
	const definition = request.tools().find(tool => tool.name === name);
	if (!definition) {
		return { ok: false, text: `Unknown tool: ${name}` };
	}
	const problem = checkInput(definition, input);
	if (problem) {
		return { ok: false, text: `Invalid input: ${problem}` };
	}
	const checked = input as ToolInput;
	try {
		return await request.runTool(name, checked);
	} catch (err) {
		return { ok: false, text: `Tool failed: ${err instanceof Error ? err.message : String(err)}` };
	}
}

async function claudeLoop(request: LoopRequest, signal: AbortSignal): Promise<void> {
	const client = anthropicClient(request.pick);
	const messages: Anthropic.Beta.BetaMessageParam[] = request.turns.map(turn => ({ role: turn.role, content: claudeContent(turn) }));
	const options = claudeOptions(request.pick);
	const progress = progressModels.test(request.pick.model);
	// Tool inputs stream as they are written; each is validated before it runs.
	const tools = () => request.tools().map(tool => ({ ...tool, input_schema: { ...tool.input_schema, required: [...tool.input_schema.required] }, eager_input_streaming: true }));
	let text = '';
	let rounds = 0;
	for (; ;) {
		const stream = client.beta.messages.stream({
			model: request.pick.model,
			max_tokens: 64000,
			cache_control: { type: 'ephemeral' },
			system: [
				{ type: 'text', text: request.system },
				{ type: 'text', text: request.workspace, cache_control: { type: 'ephemeral' } },
			],
			tools: tools(),
			messages,
			...options,
			// Without this the remarks between tool calls come back empty and long work looks stuck.
			...(progress ? { thinking: { type: 'adaptive', display: 'updates' }, betas: [...options.betas ?? [], 'thinking-display-updates-2026-08-18'] } : {}),
		}, { signal });
		stream.on('thinking', delta => {
			if (progress && delta) {
				request.onProgress(delta);
			}
		});
		stream.on('text', delta => {
			text += delta;
			request.onText(delta);
		});
		const final = await stream.finalMessage();
		const usage = final.usage;
		request.onUsage((usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.output_tokens ?? 0));
		if (final.stop_reason === 'refusal') {
			throw new QuietError(vscode.l10n.t("The model declined this request."));
		}
		if (final.stop_reason === 'max_tokens') {
			request.onNotice(vscode.l10n.t("The answer was cut off at the length limit."));
			break;
		}
		if (final.stop_reason === 'model_context_window_exceeded') {
			request.onNotice(tooLong());
			break;
		}
		// Thinking and tool blocks go back unchanged.
		messages.push({ role: 'assistant', content: final.content });
		// Tool calls run only when the turn stopped for them: any other stop can leave an input cut off.
		if (final.stop_reason !== 'tool_use') {
			break;
		}
		if (++rounds > request.maxRounds) {
			request.onNotice(vscode.l10n.t("Stopped after {0} rounds of lookups and edits.", request.maxRounds));
			break;
		}
		const results: Anthropic.Beta.BetaContentBlockParam[] = [];
		for (const block of final.content) {
			if (block.type !== 'tool_use') {
				continue;
			}
			const outcome = await callTool(request, block.name, block.input);
			results.push({ type: 'tool_result', tool_use_id: block.id, content: outcome.text, ...(outcome.ok ? {} : { is_error: true }) });
			if (signal.aborted) {
				throw new Anthropic.APIUserAbortError();
			}
		}
		const message = request.takeMessage();
		if (message) {
			// After the results, in the same turn: a message of the user, not the output of a tool.
			const content = claudeContent(message);
			results.push(...(typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content));
			text = '';
		}
		const note = request.takeNote();
		if (note) {
			results.push({ type: 'text', text: note });
		}
		messages.push({ role: 'user', content: results });
		if (text && !text.endsWith('\n')) {
			text += '\n\n';
			request.onText('\n\n');
		}
		request.onStatus(vscode.l10n.t("Thinking…"));
	}
}

function isJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

async function openaiLoop(request: LoopRequest, signal: AbortSignal): Promise<void> {
	const server = ollama(request.pick);
	const client = server ? undefined : openaiClient(request.pick);
	const tools = (): OpenAI.Chat.Completions.ChatCompletionTool[] => request.tools().map(tool => ({
		type: 'function',
		function: { name: tool.name, description: tool.description, parameters: { ...tool.input_schema } },
	}));
	const messages: Message[] = [
		{ role: 'system', content: `${request.system}\n\n${request.workspace}` },
		...request.turns.map((turn): OpenAI.Chat.Completions.ChatCompletionMessageParam => turn.role === 'user' ? { role: 'user', content: openaiUserContent(turn) } : { role: 'assistant', content: turn.content }),
	];
	const notePictures = (turn: ChatTurn | undefined) => {
		if (request.pick.provider === 'connector' && turn?.images?.length) {
			request.onNotice(vscode.l10n.t("The Connector does not take pictures. The message went without them."));
		}
	};
	notePictures(request.turns.at(-1));
	let text = '';
	let rounds = 0;
	for (; ;) {
		// Streamed: text appears as it comes; tool calls are assembled from their pieces.
		if (await server?.isLoaded(request.pick.model, signal) === false) {
			request.onStatus(vscode.l10n.t("Loading the model into memory…"));
		}
		const stream: AsyncIterable<AnswerPiece> = server ? server.chat(request.pick.model, messages, tools(), request.pick.run ?? defaultRun, signal) : await client!.chat.completions.create({
			model: request.pick.model,
			messages,
			tools: tools(),
			stream: true,
			stream_options: { include_usage: true },
			...connectorEffort(request.pick),
			...lmStudioTtl(request.pick),
		}, { signal });
		let content = '';
		let thinking = '';
		let finish: string | null = null;
		const thoughts = request.pick.provider === 'local' ? new ThoughtFilter() : undefined;
		const addText = (delta: string) => {
			if (delta) {
				const piece = !content && text && !text.endsWith('\n') ? `\n\n${delta}` : delta;
				content += delta;
				text += piece;
				request.onText(piece);
			}
		};
		const calls: { readonly index: number | undefined; id: string; name: string; arguments: string }[] = [];
		for await (const chunk of stream) {
			if (chunk.usage) {
				request.onUsage((chunk.usage.prompt_tokens ?? 0) + (chunk.usage.completion_tokens ?? 0));
			}
			const choice = chunk.choices?.[0];
			if (!choice) {
				continue;
			}
			finish = choice.finish_reason ?? finish;
			if (chunk.thinking) {
				if (!thinking) {
					request.onStatus(vscode.l10n.t("Thinking…"));
				}
				thinking += chunk.thinking;
			}
			const delta = choice.delta;
			if (delta?.content) {
				addText(thoughts ? thoughts.push(delta.content) : delta.content);
			}
			for (const call of delta?.tool_calls ?? []) {
				// Some local servers give every call the same index, or none. Then another id starts another call.
				const index: number | undefined = call.index;
				let slot = calls.findLast(other => other.index === index);
				if (!slot || (call.id && slot.id && call.id !== slot.id)) {
					slot = { index, id: '', name: '', arguments: '' };
					calls.push(slot);
				}
				slot.id = call.id || slot.id;
				slot.name = call.function?.name || slot.name;
				slot.arguments += call.function?.arguments ?? '';
			}
		}
		addText(thoughts?.finish() ?? '');
		if (!content && !calls.length && !finish) {
			// Not an answer of a model, such as the page of a proxy.
			throw new QuietError(vscode.l10n.t("The model returned no answer."));
		}
		messages.push({
			role: 'assistant',
			// The Connector goes on with a session only when it gets its answer back as it keeps it.
			content: request.pick.provider === 'connector' ? content.trim() : content,
			...(thinking ? { thinking } : {}),
			// Local servers such as the one of llama.cpp refuse the whole conversation when the input of a call in it is not JSON.
			...(calls.length ? { tool_calls: calls.map(call => ({ id: call.id, type: 'function' as const, function: { name: call.name, arguments: isJson(call.arguments) ? call.arguments : '{}' } })) } : {}),
		});
		if (!calls.length || finish === 'length') {
			if (finish === 'length') {
				request.onNotice(vscode.l10n.t("The answer was cut off at the length limit."));
			}
			break;
		}
		if (++rounds > request.maxRounds) {
			request.onNotice(vscode.l10n.t("Stopped after {0} rounds of lookups and edits.", request.maxRounds));
			break;
		}
		for (const call of calls) {
			let input: unknown;
			let outcome: ToolOutcome;
			try {
				input = JSON.parse(call.arguments || '{}');
				outcome = await callTool(request, call.name, input);
			} catch {
				outcome = { ok: false, text: 'Invalid input: the arguments are not valid JSON' };
			}
			messages.push({ role: 'tool', tool_call_id: call.id, content: outcome.text });
			if (signal.aborted) {
				throw new OpenAI.APIUserAbortError();
			}
		}
		const message = request.takeMessage();
		if (message) {
			notePictures(message);
			messages.push({ role: 'user', content: openaiUserContent(message) });
			text = '';
		}
		const note = request.takeNote();
		if (note) {
			messages.push({ role: 'user', content: note });
		}
		request.onStatus(vscode.l10n.t("Thinking…"));
	}
}

/** Runs the chat: the model answers, calls tools, sees their results, until it is done. */
export function agentLoop(request: LoopRequest, token: vscode.CancellationToken): Promise<void> {
	return withSignal(token, signal => {
		request.onStatus(vscode.l10n.t("Thinking…"));
		return request.pick.provider === 'claude' ? claudeLoop(request, signal) : openaiLoop(request, signal);
	});
}
