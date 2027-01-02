/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as http from 'http';
import * as https from 'https';

// Requests to the model servers, by other means than `fetch`: that gives up when a server says nothing for five
// minutes, and loading a large model or reading a long conversation can take longer.

/** What a model server answered instead of a result. */
export class ServerError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

/** The server cannot be reached, or the connection ended in the middle of an answer. */
export class ServerConnectionError extends Error { }

export interface RequestOptions {
	readonly method?: 'GET' | 'POST' | 'DELETE';
	readonly body?: object;
	readonly key?: string;
	readonly signal?: AbortSignal;
	/** Milliseconds until the answer has to be there. Without it, there is no limit. */
	readonly timeout?: number;
}

/** `json` without halves of characters. A text that was cut in the middle of an emoji ends with one, and every request with it would be refused. */
export function wellFormed(json: string): string {
	// JSON has whole characters as they are, and only halves in this form.
	return json.replace(/\\(?:ud[89a-f][0-9a-f]{2}|.)/g, found => found.length > 2 ? '\\ufffd' : found);
}

/** More than that is not the answer of a model server to a request for data. */
const maxAnswer = 20_000_000;

function open(url: string, { method = 'GET', body, key, signal, timeout }: RequestOptions): Promise<http.IncomingMessage> {
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		const text = body && wellFormed(JSON.stringify(body));
		const signals = [signal, timeout ? AbortSignal.timeout(timeout) : undefined].filter(signal => signal !== undefined);
		const request = (target.protocol === 'https:' ? https : http).request(target, {
			method,
			headers: {
				...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }),
				...(key ? { authorization: `Bearer ${key}` } : {}),
			},
			...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
		}, resolve);
		request.on('error', error => reject(signal?.aborted ? aborted() : new ServerConnectionError(error.message)));
		request.end(text);
	});
}

function aborted(): Error {
	const error = new Error('The request was cancelled.');
	error.name = 'AbortError';
	return error;
}

async function* pieces(response: http.IncomingMessage, signal: AbortSignal | undefined): AsyncGenerator<string> {
	response.setEncoding('utf8');
	try {
		for await (const piece of response) {
			yield piece;
		}
	} catch (error) {
		throw signal?.aborted ? aborted() : new ServerConnectionError(error instanceof Error ? error.message : String(error));
	}
}

async function textOf(response: http.IncomingMessage, signal: AbortSignal | undefined): Promise<string> {
	let text = '';
	for await (const piece of pieces(response, signal)) {
		text += piece;
		if (text.length > maxAnswer) {
			throw new ServerConnectionError('The answer is too long.');
		}
	}
	return text;
}

function parse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The message of an error, which the servers put in `error` or in `error.message`. */
function errorOf(answer: unknown): string | undefined {
	const error = (answer as { readonly error?: unknown } | undefined)?.error;
	const message = typeof error === 'object' ? (error as { readonly message?: unknown } | null)?.message : error;
	return typeof message === 'string' ? message : undefined;
}

async function check(response: http.IncomingMessage, signal: AbortSignal | undefined): Promise<void> {
	const status = response.statusCode ?? 0;
	if (status < 200 || status > 299) {
		const text = await textOf(response, signal);
		throw new ServerError(status, errorOf(parse(text)) ?? `${status} ${response.statusMessage ?? ''}`.trim());
	}
}

/** The JSON that a model server answers, or undefined when it is none. */
export async function requestJson(url: string, options: RequestOptions = {}): Promise<unknown> {
	const response = await open(url, options);
	await check(response, options.signal);
	return parse(await textOf(response, options.signal));
}

/**
 * A file to download, and its size when that is known. Not with `fetch` either: in Node 24 that ended a download, and
 * even the whole process, when the server closed the connection before everything was read.
 */
export async function openDownload(url: string, signal: AbortSignal): Promise<{ readonly content: http.IncomingMessage; readonly size: number }> {
	let address = new URL(url);
	for (let redirects = 0; redirects < 10; redirects++) {
		const content = await open(address.href, { signal });
		const { location } = content.headers;
		if (!location || (content.statusCode ?? 0) < 300 || content.statusCode! > 399) {
			await check(content, signal);
			return { content, size: Number(content.headers['content-length'] ?? 0) };
		}
		content.resume();
		const next = new URL(location, address);
		if (address.protocol === 'https:' && next.protocol !== 'https:') {
			break;
		}
		address = next;
	}
	throw new ServerConnectionError(`${address.host} sends the download somewhere else.`);
}

/** The JSON objects, one on each line, that a model server sends while it works. An error among them is thrown. */
export async function* requestLines<T>(url: string, options: RequestOptions): AsyncGenerator<T> {
	const response = await open(url, options);
	await check(response, options.signal);
	let rest = '';
	for await (const piece of pieces(response, options.signal)) {
		const lines = (rest + piece).split('\n');
		rest = lines.pop()!;
		yield* parseLines<T>(lines);
	}
	yield* parseLines<T>([rest]);
}

function* parseLines<T>(lines: readonly string[]): Generator<T> {
	for (const line of lines) {
		if (line.trim()) {
			const value = parse(line);
			const error = errorOf(value);
			if (error !== undefined) {
				throw new ServerError((value as { readonly status?: number }).status ?? 500, error);
			}
			if (value === undefined) {
				throw new ServerConnectionError('The answer is not JSON.');
			}
			yield value as T;
		}
	}
}
