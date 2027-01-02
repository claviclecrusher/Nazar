/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Ollama, OllamaModel } from './ollama';
import { requestJson, ServerError } from './serverRequest';

// The programs that offer models where AI Assist runs: on the SSH server, or on the user's computer.

export type ServerKind = 'ollama' | 'vllm' | 'llamacpp' | 'lmstudio' | 'other';

export const serverNames: Record<ServerKind, string> = { ollama: 'Ollama', vllm: 'vLLM', llamacpp: 'llama.cpp', lmstudio: 'LM Studio', other: 'Server' };

/** An address where a model server can be. */
export interface ServerAddress {
	/** With the path of the OpenAI-compatible API, such as `http://127.0.0.1:8000/v1`. */
	readonly baseUrl: string;
	readonly key?: string;
	/** From the settings. At the other addresses something else can answer, or nothing. */
	readonly isGiven: boolean;
}

/** A model as an OpenAI-compatible server reports it. */
export interface ServerModel {
	readonly id: string;
	/** The model that `id` stands for now, such as `claude-opus-5-6`. Only the Connector reports it. */
	readonly resolved?: string;
}

export interface ModelServer extends ServerAddress {
	readonly kind: ServerKind;
	readonly version?: string;
	readonly models: readonly ServerModel[];
	/** What Ollama tells about its models. */
	readonly details?: readonly OllamaModel[];
	/** Why it offers none. */
	readonly problem?: unknown;
}

/** Where the servers are unless they were told otherwise. */
const usualPorts: readonly number[] = [11434, 8000, 8080, 1234];

/** An address as a user writes it, with `/v1` when it has no path. */
export function parseAddress(text: string): string | undefined {
	const url = URL.parse(text.trim());
	if (!url || !/^https?:$/.test(url.protocol) || !url.hostname) {
		return undefined;
	}
	if (url.pathname === '/') {
		url.pathname = '/v1';
	}
	return url.href.replace(/\/+$/, '');
}

/** What tells two addresses apart. This computer has several names. */
export function addressId(baseUrl: string): string {
	const url = URL.parse(baseUrl);
	return !url ? baseUrl : `${/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname) ? 'localhost' : url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}

/** The addresses to look at: those `given`, and with `discover` the usual ones of this computer. */
export function addressesToTry(given: readonly ServerAddress[], discover: boolean): ServerAddress[] {
	const all = [...given, ...(discover ? usualPorts.map((port): ServerAddress => ({ baseUrl: `http://127.0.0.1:${port}/v1`, isGiven: false })) : [])];
	return withoutTwins(all);
}

/** Of several names for the same address, the first. */
export function withoutTwins(all: readonly ServerAddress[]): ServerAddress[] {
	return all.filter(({ baseUrl }, index) => all.findIndex(other => addressId(other.baseUrl) === addressId(baseUrl)) === index);
}

/** Long enough for a busy server, and not so long that the list of models waits for a dead address. */
const timeout = 3000;

/** The server at `address`. Undefined when none is there, and nobody said that there is. */
export async function lookAt(address: ServerAddress): Promise<ModelServer | undefined> {
	const ollama = new Ollama(address.baseUrl, address.key);
	try {
		// Both at once: another server does not know the question for the version.
		const [version, list] = await Promise.allSettled([ollama.version(timeout), requestJson(`${address.baseUrl}/models`, { key: address.key, timeout })]);
		if (version.status === 'fulfilled' && version.value !== undefined) {
			// A model that only makes vectors of texts cannot answer.
			const details = (await ollama.models(timeout)).filter(({ capabilities }) => !capabilities?.length || capabilities.includes('completion'));
			return { ...address, kind: 'ollama', version: version.value, details, models: sorted(details.map(({ name }) => ({ id: name }))) };
		}
		if (list.status === 'rejected') {
			throw list.reason;
		}
		const data = (list.value as { readonly data?: unknown } | undefined)?.data;
		const models = Array.isArray(data) ? data.filter((model): model is { readonly id: string; readonly owned_by?: string } => typeof model?.id === 'string') : undefined;
		if (!models) {
			throw new Error('The answer is not a list of models.');
		}
		return { ...address, kind: kindOf(address.baseUrl, models[0]?.owned_by), models: sorted(models.map(({ id }) => ({ id }))) };
	} catch (problem) {
		// With a key it is a model server most likely: another program would not know this path.
		const needsKey = problem instanceof ServerError && problem.status === 401;
		return address.isGiven || needsKey ? { ...address, kind: kindOf(address.baseUrl), models: [], problem } : undefined;
	}
}

function kindOf(baseUrl: string, owner?: string): ServerKind {
	const port = URL.parse(baseUrl)?.port;
	return owner === 'vllm' ? 'vllm' : owner === 'llamacpp' ? 'llamacpp' : port === '1234' ? 'lmstudio' : port === '11434' ? 'ollama' : 'other';
}

function sorted(models: ServerModel[]): ServerModel[] {
	return models.sort((a, b) => a.id < b.id ? -1 : 1);
}

/** The servers at these addresses, in their order. */
export async function findServers(addresses: readonly ServerAddress[]): Promise<ModelServer[]> {
	return (await Promise.all(addresses.map(lookAt))).filter(server => server !== undefined);
}

/** Whether the version `version` is at least `needed`. */
export function isAtLeast(version: string, needed: string): boolean {
	const numbers = (text: string) => text.split('-')[0].split('.').map(Number);
	const [a, b] = [numbers(version), numbers(needed)];
	const index = b.findIndex((value, index) => (a[index] || 0) !== value);
	return index < 0 || (a[index] || 0) > b[index];
}
