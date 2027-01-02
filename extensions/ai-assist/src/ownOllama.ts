/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import * as zlib from 'zlib';
import { ServerAddress } from './modelServers';
import { Ollama } from './ollama';
import { openDownload } from './serverRequest';

// The Ollama that Nazar installs in the home folder, without the rights of an administrator, where there is none or
// only one that is too old. It is the official program, in a folder of its own that can be deleted at any time. The
// models are where every Ollama of the user has them, in ~/.ollama/models or OLLAMA_MODELS.

const folder = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'nazar', 'ollama');
const program = path.join(folder, 'bin', 'ollama');
const logFile = path.join(path.dirname(folder), 'ollama.log');
/** One for each user: on a server that several people use, each has their own. */
const port = 11435 + (process.getuid?.() ?? 0) % 1000;
export const ownBaseUrl = `http://127.0.0.1:${port}/v1`;
/** The unpacked program with its libraries for the GPUs, roughly. */
const spaceNeeded = 8e9;

const architectures: Partial<Record<NodeJS.Architecture, string>> = { x64: 'amd64', arm64: 'arm64' };

export function canInstall(): boolean {
	return process.platform === 'linux' && !!architectures[process.arch];
}

export async function isInstalled(): Promise<boolean> {
	return canInstall() && await fs.promises.access(program).then(() => true, () => false);
}

/** Free bytes where `target` is, or is going to be. */
export async function freeSpace(target: string): Promise<number> {
	for (let current = target; ; current = path.dirname(current)) {
		try {
			const { bavail, bsize } = await fs.promises.statfs(current);
			return bavail * bsize;
		} catch (error) {
			if (current === path.dirname(current)) {
				throw error;
			}
		}
	}
}

/** Where the own Ollama has its models. */
export const modelsFolder = process.env.OLLAMA_MODELS || path.join(os.homedir(), '.ollama', 'models');

/** Bytes on the disk of downloads that were interrupted. The next one goes on from there. */
export async function interruptedDownloads(): Promise<number> {
	const blobs = path.join(modelsFolder, 'blobs');
	const names = await fs.promises.readdir(blobs).catch((): string[] => []);
	// The files have their full size from the start, with holes: only the blocks tell what is there.
	const sizes = await Promise.all(names.filter(name => name.endsWith('-partial')).map(name => fs.promises.stat(path.join(blobs, name)).then(({ blocks }) => blocks * 512, () => 0)));
	return sizes.reduce((sum, size) => sum + size, 0);
}

/** Counts the bytes that go through. */
function counter(onBytes: (bytes: number) => void): Transform {
	let bytes = 0;
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			onBytes(bytes += chunk.length);
			callback(undefined, chunk);
		},
	});
}

/** Downloads and unpacks the newest Ollama, in place of the one that Nazar installed before. */
export async function install(signal: AbortSignal, onProgress: (completed: number, total: number) => void): Promise<void> {
	if (await freeSpace(folder) < spaceNeeded) {
		throw new Error(`Ollama needs about ${spaceNeeded / 1e9} GB in ${path.dirname(folder)}, and there is less.`);
	}
	const address = process.env.NAZAR_OLLAMA_DOWNLOAD || `https://ollama.com/download/ollama-linux-${architectures[process.arch]}.tar.zst`;
	const { content, size } = await openDownload(address, signal);
	// Before its content is read: an error until then has to have somebody who hears it.
	content.on('error', () => undefined);
	await fs.promises.mkdir(path.dirname(folder), { recursive: true });
	// Next to the old one until it is complete: an interrupted download leaves that as it was.
	const fresh = await fs.promises.mkdtemp(path.join(path.dirname(folder), freshName(process.pid)));
	try {
		await unpack(content, fresh, signal, bytes => onProgress(bytes, size));
		const { stdout } = await promisify(execFile)(path.join(fresh, 'bin', 'ollama'), ['--version'], { signal });
		if (!/version/.test(stdout)) {
			throw new Error('The download is not Ollama.');
		}
		await stop();
		await fs.promises.rm(folder, { recursive: true, force: true });
		await fs.promises.rename(fresh, folder);
	} finally {
		await fs.promises.rm(fresh, { recursive: true, force: true });
	}
}

/** What the folders begin with that this process installs into. The home folder can be the same on several computers. */
const freshName = (id: number) => `${path.basename(folder)}-${os.hostname()}-${id}-`;

/** Removes what installations left that could not clean up, because their window was closed or the server went down. */
async function removeLeftovers(): Promise<void> {
	const parent = path.dirname(folder);
	for (const name of await fs.promises.readdir(parent).catch((): string[] => [])) {
		const id = Number(/-(?<id>\d+)-[^-]+$/.exec(name)?.groups?.id);
		if (id && name.startsWith(freshName(id)) && !await fs.promises.access(`/proc/${id}`).then(() => true, () => false)) {
			await fs.promises.rm(path.join(parent, name), { recursive: true, force: true });
		}
	}
}

/** Unpacks a `.tar.zst`. `tar` itself needs the program `zstd` for that, which many servers do not have. */
async function unpack(archive: Readable, target: string, signal: AbortSignal, onBytes: (bytes: number) => void): Promise<void> {
	const tar = spawn('tar', ['-xf', '-', '-C', target], { stdio: ['pipe', 'ignore', 'pipe'] });
	let problem = '';
	tar.stderr.setEncoding('utf8').on('data', text => problem = (problem + text).slice(-2000));
	const end = new Promise<void>((resolve, reject) => {
		tar.on('error', reject);
		tar.on('close', code => code === 0 ? resolve() : reject(new Error(problem.trim() || `tar ended with ${code}`)));
	});
	// When tar fails, its message says more than that nobody reads any more.
	const [written, unpacked] = await Promise.allSettled([pipeline(archive, counter(onBytes), zlib.createZstdDecompress(), tar.stdin, { signal }).catch(error => {
		tar.stdin.destroy();
		throw error;
	}), end]);
	if (signal.aborted) {
		throw signal.reason;
	}
	for (const result of [unpacked, written]) {
		if (result.status === 'rejected') {
			throw result.reason;
		}
	}
}

/** The process of the own Ollama. Others that the user runs stay out of this. */
async function findProcess(): Promise<number | undefined> {
	for (const name of await fs.promises.readdir('/proc')) {
		if (/^\d+$/.test(name)) {
			const target = await fs.promises.readlink(`/proc/${name}/exe`).catch(() => '');
			if (target.replace(/ \(deleted\)$/, '') === await fs.promises.realpath(program).catch(() => program)) {
				return Number(name);
			}
		}
	}
	return undefined;
}

async function stop(): Promise<void> {
	const id = await findProcess();
	if (id === undefined) {
		return;
	}
	process.kill(id, 'SIGTERM');
	for (let wait = 0; wait < 100 && await findProcess() !== undefined; wait++) {
		await new Promise(resolve => setTimeout(resolve, 100));
	}
}

async function answers(): Promise<boolean> {
	return new Ollama(ownBaseUrl).version(1000).then(version => version !== undefined, () => false);
}

let starting: Promise<void> | undefined;

/** Starts the own Ollama unless it runs. It goes on when the window closes, and has no model in memory until one is asked. */
export function start(): Promise<void> {
	return starting ??= run().finally(() => starting = undefined);
}

async function run(): Promise<void> {
	if (await answers()) {
		if (await findProcess() === undefined) {
			// What is asked would go to a program of somebody else.
			throw new Error(`Another program uses the port ${port}, which Nazar starts Ollama at.`);
		}
		return;
	}
	const log = await fs.promises.open(logFile, 'w', 0o600);
	let server: ChildProcess;
	try {
		server = spawn(program, ['serve'], {
			detached: true,
			stdio: ['ignore', log.fd, log.fd],
			env: {
				...process.env,
				OLLAMA_HOST: `127.0.0.1:${port}`,
				// What is asked stays on this server.
				OLLAMA_NO_CLOUD: '1',
			},
		});
	} finally {
		await log.close();
	}
	let isGone = false;
	server.on('error', () => isGone = true);
	server.on('exit', () => isGone = true);
	server.unref();
	for (let wait = 0; wait < 150; wait++) {
		if (await answers()) {
			return;
		}
		// Another window may have started it at the same moment, and then this one found its port taken.
		if (isGone && await findProcess() === undefined) {
			break;
		}
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	throw new Error(`Ollama did not start. ${(await fs.promises.readFile(logFile, 'utf8').catch(() => '')).trim().split('\n').at(-1) ?? ''} (${logFile})`);
}

let cleaning: Promise<void> | undefined;

/** The own Ollama, started when it is installed and does not run. */
export async function ownServer(): Promise<ServerAddress | undefined> {
	cleaning ??= removeLeftovers().catch(error => console.error('[ai-assist] could not remove an old download', error));
	if (!await isInstalled()) {
		return undefined;
	}
	try {
		await start();
		return { baseUrl: ownBaseUrl, isGiven: true };
	} catch (error) {
		console.error('[ai-assist] could not start Ollama', error);
		return undefined;
	}
}
