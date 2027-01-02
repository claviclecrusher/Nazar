/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LogOutputChannel, Uri, window } from 'vscode';
import { Operation, OperationManager } from '../operation';
import { Repository } from '../repository';

interface IFileChangeHarness {
	readonly isRepositoryHuge: false | { limit: number };
	readonly root: string;
	readonly dotGit: { path: string; commonPath?: string };
	readonly operations: Pick<OperationManager, 'isIdle' | 'isOnlyRunning'>;
	readonly logger: { trace(message: string): void };
	eventuallyUpdateWhenIdleAndWait(): void;
	isInGitFolder(uri: Uri): boolean;
}

const onFileChange = Reflect.get(Repository.prototype, 'onFileChange') as (this: IFileChangeHarness, uri: Uri) => void;
const isInGitFolder = Reflect.get(Repository.prototype, 'isInGitFolder') as (this: IFileChangeHarness, uri: Uri) => boolean;

suite('Repository - onFileChange', () => {
	const base = path.join(path.sep, 'repos');
	const root = path.join(base, 'worktree');
	const dotGit = path.join(base, 'main', '.git', 'worktrees', 'worktree');
	let logger: LogOutputChannel;

	suiteSetup(() => {
		logger = window.createOutputChannel('git file change test', { log: true });
	});

	suiteTeardown(() => logger.dispose());

	function scheduledUpdates(isRepositoryHuge: false | { limit: number }, paths: string[], running: readonly Operation[] = []): string[] {
		const scheduled: string[] = [];
		const operations = new OperationManager(logger);
		running.forEach(operation => operations.start(operation));
		for (const changedPath of paths) {
			let updated = false;
			const harness: IFileChangeHarness = {
				isRepositoryHuge,
				root,
				dotGit: { path: dotGit, commonPath: path.join(base, 'main', '.git') },
				operations,
				logger: { trace: () => { } },
				eventuallyUpdateWhenIdleAndWait: () => { updated = true; },
				isInGitFolder(changed) { return isInGitFolder.call(this, changed); }
			};
			onFileChange.call(harness, Uri.file(changedPath));
			if (updated) {
				scheduled.push(path.relative(base, changedPath));
			}
		}
		return scheduled;
	}

	test('a huge repository still refreshes when its root or git folder changes', () => {
		const paths = [
			root,
			path.join(root, 'src', 'file.ts'),
			dotGit,
			path.join(dotGit, 'index'),
			path.join(base, 'main', '.git', 'worktrees')
		];

		assert.deepStrictEqual({
			huge: scheduledUpdates({ limit: 10000 }, paths),
			notHuge: scheduledUpdates(false, paths)
		}, {
			huge: [
				path.join('worktree'),
				path.join('main', '.git', 'worktrees', 'worktree')
			],
			notHuge: paths.map(p => path.relative(base, p))
		});
	});

	test('a file that changes while an operation runs is not missed', () => {
		const file = path.join(root, 'src', 'file.ts');
		const paths = [file, path.join(dotGit, 'index'), path.join(base, 'main', '.git', 'refs')];

		assert.deepStrictEqual({
			status: scheduledUpdates(false, paths, [Operation.Status, Operation.CheckIgnore]),
			commit: scheduledUpdates(false, paths, [Operation.Status, Operation.Commit])
		}, {
			status: paths.map(p => path.relative(base, p)),
			commit: [path.relative(base, file)]
		});
	});
});

interface IStatusLimitHarness {
	isRepositoryHuge: false | { limit: number };
	readonly didWarnAboutLimit: boolean;
	readonly repository: { root: string; dotGit: { path: string }; getStatus(): Promise<{ status: never[]; statusLength: number; didHitLimit: boolean }> };
	readonly telemetryReporter: { sendTelemetryEvent(): void };
	readonly logger: { info(message: string): void };
	readonly _onDidCheckStatusLimit: { fire(): void };
	isIndexLocked(): Promise<boolean>;
	findKnownHugeFolderPathsToIgnore(): Promise<string[]>;
}

const getStatus = Reflect.get(Repository.prototype, 'getStatus') as (this: IStatusLimitHarness) => Promise<unknown>;
const isIndexLocked = Reflect.get(Repository.prototype, 'isIndexLocked') as (this: IStatusLimitHarness) => Promise<boolean>;

suite('Repository - status limit', () => {
	let dotGit: string;

	setup(async () => {
		dotGit = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'git-status-limit-'));
	});

	teardown(async () => {
		await fs.promises.rm(dotGit, { recursive: true, force: true });
	});

	async function hitStatusLimit(indexLock: 'none' | 'releasedDuringStatus' | 'takenDuringStatus'): Promise<{ huge: false | { limit: number }; warned: boolean }> {
		const indexLockPath = path.join(dotGit, 'index.lock');
		if (indexLock === 'releasedDuringStatus') {
			await fs.promises.writeFile(indexLockPath, '');
		}

		const warning = new Error('warned');
		const harness: IStatusLimitHarness = {
			isRepositoryHuge: false,
			didWarnAboutLimit: false,
			repository: {
				root: dotGit,
				dotGit: { path: dotGit },
				getStatus: async () => {
					if (indexLock === 'releasedDuringStatus') {
						await fs.promises.rm(indexLockPath);
					} else if (indexLock === 'takenDuringStatus') {
						await fs.promises.writeFile(indexLockPath, '');
					}
					return { status: [], statusLength: 10001, didHitLimit: true };
				}
			},
			telemetryReporter: { sendTelemetryEvent: () => { } },
			logger: { info: () => { } },
			_onDidCheckStatusLimit: { fire: () => { } },
			isIndexLocked() { return isIndexLocked.call(this); },
			findKnownHugeFolderPathsToIgnore: () => Promise.reject(warning)
		};

		const warned = await getStatus.call(harness).then(() => false, err => {
			if (err !== warning) {
				throw err;
			}
			return true;
		});
		return { huge: harness.isRepositoryHuge, warned };
	}

	test('a status that hits the limit while another git operation holds the index lock neither warns nor marks the repository as huge', async () => {
		assert.deepStrictEqual({
			none: await hitStatusLimit('none'),
			releasedDuringStatus: await hitStatusLimit('releasedDuringStatus'),
			takenDuringStatus: await hitStatusLimit('takenDuringStatus')
		}, {
			none: { huge: { limit: 10000 }, warned: true },
			releasedDuringStatus: { huge: false, warned: false },
			takenDuringStatus: { huge: false, warned: false }
		});
	});
});
