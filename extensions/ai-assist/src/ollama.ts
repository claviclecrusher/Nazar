/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type OpenAI from 'openai';
import { requestJson, requestLines, ServerConnectionError } from './serverRequest';

// Ollama through its own API. Its OpenAI-compatible one can neither say how long a model stays in memory nor how
// much of a conversation the model sees, and leaves out the beginning of a long one without a word.

/** A model that Ollama has on its disk. */
export interface OllamaModel {
	readonly name: string;
	/** Bytes on the disk. */
	readonly size: number;
	readonly parameters?: string;
	readonly quantization?: string;
	/** What it can do, such as `tools`. Older versions do not tell. */
	readonly capabilities?: readonly string[];
	/** It runs on another computer, such as the cloud of Ollama: what it is asked leaves the server. */
	readonly isRemote: boolean;
}

/** A model that is in memory. */
export interface LoadedModel {
	readonly name: string;
	/** Bytes of memory with what it remembers of conversations, and how many of them are on the GPU. */
	readonly size: number;
	readonly sizeOnGpu: number;
	/** When it is taken out of memory, unless it is asked again before. */
	readonly expiresAt: number;
	readonly contextLength?: number;
}

export interface PullProgress {
	readonly status: string;
	readonly completed: number;
	readonly total: number;
}

interface ModelDetails {
	readonly parameter_size?: string;
	readonly quantization_level?: string;
}

/** How a model is run. */
export interface RunOptions {
	/** Minutes until the model is taken out of memory after the last request. */
	readonly unloadAfter: number;
	/** How many tokens of a conversation the model sees, or 0 for what Ollama chooses. */
	readonly contextLength: number;
	/** How much the model thinks, as it calls that itself. Empty: what its maker chose. */
	readonly effort: string;
}

/** A piece of an answer, as the chat completions of OpenAI have it, and with the thoughts that go back to the model. */
export type AnswerPiece = Pick<OpenAI.Chat.Completions.ChatCompletionChunk, 'choices' | 'usage'> & { readonly thinking?: string };

/** A message of the conversation. Between its tool calls a model gets back what it thought. */
export type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam & { readonly thinking?: string };

interface ChatEvent {
	readonly message?: {
		readonly content?: string;
		readonly thinking?: string;
		readonly tool_calls?: readonly { readonly id?: string; readonly function: { readonly name: string; readonly arguments?: object } }[];
	};
	readonly done?: boolean;
	readonly done_reason?: string;
	readonly prompt_eval_count?: number;
	readonly eval_count?: number;
}

/** Ollama adds the version to a name without one. */
const fullName = (name: string) => name.includes(':', name.lastIndexOf('/') + 1) ? name : `${name}:latest`;
const isSameModel = (a: string, b: string) => fullName(a).toLowerCase() === fullName(b).toLowerCase();

/** The levels of thinking that the models have, which do not change. */
const levels = new Map<string, Promise<readonly unknown[]>>();

/** The models that this window asked something. Others that are in memory can be in use by somebody else. */
const asked = new Set<string>();
/** The models that are being loaded, or why that failed. */
const loading = new Map<string, { problem?: unknown }>();

export class Ollama {

	private readonly root: string;

	/** `baseUrl` is the address of its OpenAI-compatible API, as the settings have it. */
	constructor(baseUrl: string, private readonly key?: string) {
		this.root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
	}

	/** The version, or undefined when something else answers there. */
	async version(timeout: number): Promise<string | undefined> {
		const answer = await requestJson(`${this.root}/api/version`, { key: this.key, timeout }) as { readonly version?: unknown } | undefined;
		return typeof answer?.version === 'string' ? answer.version : undefined;
	}

	async models(timeout: number): Promise<OllamaModel[]> {
		const answer = await requestJson(`${this.root}/api/tags`, { key: this.key, timeout }) as { readonly models?: readonly { readonly name: string; readonly size?: number; readonly details?: ModelDetails; readonly capabilities?: readonly string[]; readonly remote_host?: string }[] } | undefined;
		return (answer?.models ?? []).map(({ name, size = 0, details, capabilities, remote_host }) => ({
			name, size, capabilities, parameters: details?.parameter_size, quantization: details?.quantization_level, isRemote: !!remote_host,
		}));
	}

	async loaded(timeout?: number): Promise<LoadedModel[]> {
		const answer = await requestJson(`${this.root}/api/ps`, { key: this.key, timeout }) as { readonly models?: readonly { readonly name: string; readonly size?: number; readonly size_vram?: number; readonly expires_at: string; readonly context_length?: number }[] } | undefined;
		return (answer?.models ?? []).map(({ name, size = 0, size_vram: sizeOnGpu = 0, expires_at, context_length: contextLength }) => ({ name, size, sizeOnGpu, expiresAt: Date.parse(expires_at), contextLength }));
	}

	async isLoaded(model: string, signal: AbortSignal): Promise<boolean> {
		const answer = await requestJson(`${this.root}/api/ps`, { key: this.key, signal }) as { readonly models?: readonly { readonly name: string }[] } | undefined;
		return !!answer?.models?.some(({ name }) => isSameModel(name, model));
	}

	/** Whether this window asked `model` something, and did not only find it in memory. */
	wasAsked(model: string): boolean {
		return asked.has(this.id(model));
	}

	private id(model: string): string {
		return `${this.root} ${fullName(model).toLowerCase()}`;
	}

	/**
	 * Whether `model` is in memory. If not, it is loaded from now on, also when nobody waits for it any more: Ollama ends
	 * the loading with the request that started it, and while the user types no request lasts long enough for that.
	 */
	async isReady(model: string, run: RunOptions, signal: AbortSignal): Promise<boolean> {
		const id = this.id(model);
		const before = loading.get(id);
		if (before) {
			if (before.problem) {
				loading.delete(id);
				throw before.problem;
			}
			return false;
		}
		if (await this.isLoaded(model, signal)) {
			return true;
		}
		if (!loading.has(id)) {
			asked.add(id);
			const load: { problem?: unknown } = {};
			loading.set(id, load);
			requestJson(`${this.root}/api/generate`, { method: 'POST', key: this.key, body: { model, stream: false, keep_alive: `${run.unloadAfter}m`, ...(run.contextLength ? { options: { num_ctx: run.contextLength } } : {}) } })
				.then(() => loading.delete(id), problem => load.problem = problem);
		}
		return false;
	}

	/** Takes the model and what it remembers of conversations out of memory now. */
	async unload(model: string): Promise<void> {
		await requestJson(`${this.root}/api/generate`, { method: 'POST', key: this.key, body: { model, keep_alive: 0, stream: false }, timeout: 60_000 });
	}

	async remove(model: string): Promise<void> {
		await requestJson(`${this.root}/api/delete`, { method: 'DELETE', key: this.key, body: { model }, timeout: 60_000 });
	}

	/** Downloads `model`. What was there of it after an interruption is not loaded again. */
	async pull(model: string, signal: AbortSignal, onProgress: (progress: PullProgress) => void): Promise<void> {
		const parts = new Map<string, { readonly completed: number; readonly total: number }>();
		let isDone = false;
		for await (const { status, digest, total, completed } of requestLines<{ readonly status: string; readonly digest?: string; readonly total?: number; readonly completed?: number }>(`${this.root}/api/pull`, { method: 'POST', key: this.key, body: { model, stream: true }, signal })) {
			if (digest && total) {
				parts.set(digest, { completed: completed ?? 0, total });
			}
			isDone = status === 'success';
			const sum = (key: 'completed' | 'total') => [...parts.values()].reduce((sum, part) => sum + part[key], 0);
			onProgress({ status, completed: sum('completed'), total: sum('total') });
		}
		if (!isDone) {
			throw new ServerConnectionError('The download ended early.');
		}
	}

	private levels(model: string): Promise<readonly unknown[]> {
		const id = `${this.root} ${model}`;
		let found = levels.get(id);
		if (!found) {
			found = (requestJson(`${this.root}/api/show`, { method: 'POST', key: this.key, body: { model } }) as Promise<{ readonly thinking?: { readonly values?: readonly unknown[] } } | undefined>).then(answer => answer?.thinking?.values ?? []);
			levels.set(id, found);
			found.catch(() => levels.delete(id));
		}
		return found;
	}

	/** One answer of `model`, piece by piece. With `quick` it thinks as little as it can, and answers in at most so many tokens. */
	async *chat(model: string, messages: readonly Message[], tools: readonly OpenAI.Chat.Completions.ChatCompletionTool[], run: RunOptions, signal: AbortSignal, quick?: number): AsyncGenerator<AnswerPiece> {
		const think = quick ? false : run.effort && (await this.levels(model)).includes(run.effort) ? run.effort : undefined;
		const body = {
			model,
			messages: nativeMessages(messages),
			...(tools.length ? { tools } : {}),
			...(think === undefined ? {} : { think }),
			keep_alive: `${run.unloadAfter}m`,
			// Rather an error than an answer of a model that did not see the beginning.
			truncate: false,
			shift: false,
			options: {
				...(run.contextLength ? { num_ctx: run.contextLength } : {}),
				...(quick ? { num_predict: quick } : {}),
			},
			stream: true,
		};
		asked.add(this.id(model));
		let calls = 0;
		for await (const { message, done, done_reason, prompt_eval_count = 0, eval_count = 0 } of requestLines<ChatEvent>(`${this.root}/api/chat`, { method: 'POST', key: this.key, body, signal })) {
			const toolCalls = message?.tool_calls?.map(({ id, function: { name, arguments: input } }) => {
				const index = calls++;
				return { index, id: id || `call_${messages.length}_${index}`, type: 'function' as const, function: { name, arguments: JSON.stringify(input ?? {}) } };
			});
			yield {
				choices: [{
					index: 0,
					delta: { content: message?.content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
					finish_reason: !done ? null : done_reason === 'length' ? 'length' : calls ? 'tool_calls' : 'stop',
				}],
				thinking: message?.thinking,
				...(done ? { usage: { prompt_tokens: prompt_eval_count, completion_tokens: eval_count, total_tokens: prompt_eval_count + eval_count } } : {}),
			};
			if (done) {
				return;
			}
		}
		throw new ServerConnectionError('The answer ended early.');
	}
}

/** The conversation as Ollama takes it: texts and pictures apart, and the input of calls as an object. */
function nativeMessages(messages: readonly Message[]): object[] {
	const names = new Map<string, string>();
	return messages.map(message => {
		const parts = typeof message.content === 'string' ? [] : message.content ?? [];
		const content = typeof message.content === 'string' ? message.content : parts.map(part => part.type === 'text' ? part.text : '').filter(text => text).join('\n\n');
		const images = parts.flatMap(part => part.type === 'image_url' ? [part.image_url.url.replace(/^data:[^,]*,/, '')] : []);
		const calls = message.role === 'assistant' ? message.tool_calls?.filter(call => call.type === 'function') : undefined;
		calls?.forEach(({ id, function: { name } }) => names.set(id, name));
		return {
			role: message.role,
			content,
			...(images.length ? { images } : {}),
			...(message.thinking ? { thinking: message.thinking } : {}),
			...(calls?.length ? { tool_calls: calls.map(({ id, function: { name, arguments: input } }) => ({ id, type: 'function', function: { name, arguments: JSON.parse(input || '{}') } })) } : {}),
			...(message.role === 'tool' ? { tool_call_id: message.tool_call_id, tool_name: names.get(message.tool_call_id) } : {}),
		};
	});
}
