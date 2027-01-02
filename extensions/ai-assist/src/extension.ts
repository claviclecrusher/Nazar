/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as vscode from 'vscode';
import { setApiKey } from './apiKey';
import { BackgroundCommands } from './background';
import { ChatView } from './chatView';
import { generateCommitMessage } from './commitMessage';
import { CommandWatcher } from './commandChanges';
import { Completion } from './completion';
import { FixWithAi } from './fixWithAi';
import { inlineEdit, selectModel } from './inlineEdit';
import { KeysPanel } from './keysPanel';
import { Marks } from './marks';
import { MergeAssist, ProposeRequest } from './mergeAssist';
import { friendly, hasClaudeCredentials, listModels } from './model';
import { findServers, withoutTwins } from './modelServers';
import { Mode } from './modes';
import { ownServer } from './ownOllama';
import { PendingEdits } from './pendingEdits';
import { choosePlace } from './place';
import { KnownCode, Recommender } from './recommender';
import { whenTrusted } from './restricted';
import { RuleChecker, RuleRequest } from './ruleCheck';
import { openProjectRules } from './rules';
import { ServersPanel } from './serversPanel';
import { Settings } from './settings';
import { Summarizer } from './summarizer';
import { Projects } from './projects';
import { SymbolMap } from './symbolMap';
import { WorkspaceTools } from './tools';

export function activate(context: vscode.ExtensionContext): void {
	if (vscode.workspace.isTrusted) {
		start(context);
	} else {
		whenTrusted(context, () => start(context));
	}
}

/** Conversations, earlier states of files and outputs of commands are kept there: not for other users of a server. */
async function keepStoragePrivate({ globalStorageUri }: vscode.ExtensionContext): Promise<void> {
	try {
		await fs.promises.mkdir(globalStorageUri.fsPath, { recursive: true });
		await fs.promises.chmod(globalStorageUri.fsPath, 0o700);
	} catch (error) {
		console.error('[ai-assist] could not make the storage private', error);
	}
}

function start(context: vscode.ExtensionContext): void {
	keepStoragePrivate(context);
	const settings = new Settings(context, listModels, hasClaudeCredentials, async addresses => {
		const own = await ownServer();
		return findServers(own ? withoutTwins([...addresses, own]) : addresses);
	});
	const pending = new PendingEdits();
	const marks = new Marks();
	const background = new BackgroundCommands(context);
	const symbols: SymbolMap = new SymbolMap(context, {
		files: (patterns, max, token) => tools.files(patterns, max, token),
		display: uri => tools.display(uri),
	});
	const projects = new Projects(() => symbols.currentFiles());
	symbols.findProjects = files => projects.take(files);
	const watcher = new CommandWatcher(pending, uri => tools.display(uri));
	const tools: WorkspaceTools = new WorkspaceTools(pending, marks, background, (query, within, scope) => symbols.find(query, within, scope), projects, watcher);
	const chat = new ChatView(context, settings, tools, pending, marks, background, symbols, projects);

	const summarizer = new Summarizer(settings, symbols, projects);
	const completion = new Completion(settings);
	const ruleChecker = new RuleChecker(settings, tools, symbols, projects, () => chat.isBusy);
	const recommender = new Recommender(settings, tools, symbols, projects);
	const mergeAssist = new MergeAssist(settings, () => chat.lastQuestion);
	const keys = new KeysPanel(context, settings, () => chat.refresh());

	const servers = new ServersPanel(context, settings, () => chat.refresh());

	context.subscriptions.push(
		pending, marks, background, watcher, projects, symbols, summarizer, chat, completion, ruleChecker, mergeAssist, keys, servers,
		vscode.languages.registerCodeActionsProvider({ pattern: '**' }, new FixWithAi(), FixWithAi.metadata),
		vscode.window.registerWebviewViewProvider(ChatView.viewId, chat, { webviewOptions: { retainContextWhenHidden: true } }),
		vscode.commands.registerCommand('aiAssist.openChat', () => chat.show()),
		vscode.commands.registerCommand('aiAssist.newChat', () => chat.newChat()),
		vscode.commands.registerCommand('aiAssist.chatHistory', () => chat.pickChat()),
		vscode.commands.registerCommand('aiAssist.addTerminalSelectionToChat', () => chat.addTerminalSelection()),
		vscode.commands.registerCommand('aiAssist.addFileToChat', (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
			const active = vscode.window.activeTextEditor?.document.uri;
			return chat.addFiles(uris?.length ? uris : uri ? [uri] : active ? [active] : []);
		}),
		vscode.commands.registerCommand('aiAssist.stop', () => chat.stop()),
		vscode.commands.registerCommand('aiAssist.runWaitingCommand', () => chat.answerCommand('run')),
		vscode.commands.registerCommand('aiAssist.skipWaitingCommand', () => chat.answerCommand('skip')),
		vscode.commands.registerCommand('aiAssist.forgetAllowedCommands', () => chat.forgetAllowedCommands()),
		projects.onDidFind(repositories => symbols.setProjects(repositories)),
		vscode.commands.registerCommand('_aiAssist.projects', () => projects.find()),
		vscode.commands.registerCommand('_aiAssist.symbolMap', () => symbols.all()),
		vscode.commands.registerCommand('_aiAssist.symbolMapWithout', (originals: { readonly uri: Parameters<typeof vscode.Uri.from>[0]; readonly text?: string }[]) => symbols.without(originals.map(({ uri, text }) => ({ uri: vscode.Uri.from(uri), text })))),
		vscode.commands.registerCommand('_aiAssist.checkRules', (rules: readonly RuleRequest[], isAutomatic: boolean) => ruleChecker.run(rules, isAutomatic)),
		vscode.commands.registerCommand('_aiAssist.stopRuleCheck', () => ruleChecker.stop()),
		vscode.commands.registerCommand('_aiAssist.proposeMerge', (request: ProposeRequest) => mergeAssist.propose(request)),
		vscode.commands.registerCommand('_aiAssist.stopMerge', (id: string) => mergeAssist.stop(id)),
		vscode.commands.registerCommand('_aiAssist.recommendImportantCode', (known: readonly KnownCode[]) => recommender.run(known)),
		vscode.commands.registerCommand('_aiAssist.answerQuestion', (answer: string) => chat.answerQuestion(answer)),
		vscode.commands.registerCommand('_aiAssist.isAsking', () => chat.isAsking),
		vscode.commands.registerCommand('_aiAssist.continue', () => chat.continue()),
		vscode.commands.registerCommand('_aiAssist.restore', (index: number) => chat.restore(index, true)),
		vscode.commands.registerCommand('aiAssist.fixProblems', async (uri: vscode.Uri, problems: { line: number; message: string }[]) => {
			await chat.show();
			await chat.ask(`${vscode.l10n.t("Fix this problem:")}\n${problems.map(({ line, message }) => `${tools.display(uri)}:${line}: ${message}`).join('\n')}`, 'edit');
		}),
		vscode.commands.registerCommand('aiAssist.toggleCompletion', async () => {
			const enable = !settings.completionEnabled;
			await settings.setCompletionEnabled(enable);
			if (enable) {
				const pick = await settings.resolve('completion').catch(() => undefined);
				vscode.window.showInformationMessage(pick
					? vscode.l10n.t("AI completion while typing is on, with {0}. Every pause in typing sends a request to it.", pick.model)
					: vscode.l10n.t("AI completion while typing is on, but no model is configured."));
			}
		}),
		vscode.commands.registerCommand('aiAssist.selectCompletionModel', () => selectModel(settings, 'completion')),
		vscode.commands.registerCommand('aiAssist.summarizeCode', () => summarizer.run()),
		vscode.commands.registerCommand('aiAssist.selectSummaryModel', () => selectModel(settings, 'summary')),
		vscode.commands.registerCommand('aiAssist.turnOnSummaryUpdates', () => summarizer.setAutoUpdate(true)),
		vscode.commands.registerCommand('aiAssist.turnOffSummaryUpdates', () => summarizer.setAutoUpdate(false)),
		vscode.commands.registerCommand('aiAssist.ask', async (text?: string, mode?: Mode, model?: string) => {
			if (model) {
				await settings.remember('chat', model);
			}
			const question = text ?? await vscode.window.showInputBox({ title: vscode.l10n.t("Ask AI Assist"), ignoreFocusOut: true });
			if (question?.trim()) {
				await chat.show();
				await chat.ask(question, mode);
			}
		}),
		vscode.commands.registerCommand('aiAssist.addSelectionToChat', () => chat.addSelection()),
		vscode.commands.registerCommand('aiAssist.inlineEdit', (instruction?: string) => inlineEdit(settings, pending, instruction)),
		vscode.commands.registerCommand('aiAssist.selectEditModel', () => selectModel(settings, 'edit')),
		vscode.commands.registerCommand('aiAssist.generateCommitMessage', (root?: vscode.Uri, _groups?: object, token?: vscode.CancellationToken) => generateCommitMessage(settings, root, token)),
		vscode.commands.registerCommand('aiAssist.clearMarks', () => marks.clear()),
		vscode.commands.registerCommand('aiAssist.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', 'aiAssist')),
		vscode.commands.registerCommand('aiAssist.setApiKey', async () => {
			if (await setApiKey(settings)) {
				await chat.refresh();
			}
		}),
		vscode.commands.registerCommand('aiAssist.openProjectRules', () => openProjectRules(projects.folder).catch(error => vscode.window.showErrorMessage(friendly(error)))),
		vscode.commands.registerCommand('aiAssist.openGlobalRules', () => vscode.commands.executeCommand('workbench.action.openSettings', '@id:aiAssist.rules')),
		vscode.commands.registerCommand('aiAssist.manageApiKeys', () => keys.show()),
		vscode.commands.registerCommand('aiAssist.manageServerModels', () => servers.show()),
		vscode.commands.registerCommand('aiAssist.choosePlace', () => choosePlace()),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('aiAssist')) {
				chat.refresh();
				completion.update();
				summarizer.update();
			}
		}),
	);
}
