# AI Assist

The built-in AI assistant of Nazar, a fork of VS Code. It talks to Claude, OpenAI, a local OpenAI-compatible server (Ollama, LM Studio, llama.cpp), or Claude Code on your own server through the Connector, with your own keys; nothing goes through a third-party service.

## Features

- **Chat** (`Ctrl+Alt+I`, in the secondary side bar) answers questions about the workspace. It reads files, searches them (leaving out what `.gitignore` excludes) and looks at the problems the editor reports. The menu below the input box chooses what it may do:

  | Mode | Changes code | Runs commands | |
  |---|---|---|---|
  | **Ask** | no | no | Answers, and highlights the related places in yellow |
  | **Plan** | no | no | Checks the request against the code, points out what you misunderstand, and lets you decide what is open |
  | **Edit** | proposes | no | You accept or reject each change |
  | **Run** | no | after your approval | Runs what you ask for. Scripts it needs are temporary files in `.nazar/tmp` |
  | **Auto** | at once | at once | Changes, runs and repeats until the task is done. The changes stay marked, so you can accept or reject them afterwards. Scripts it only needs to try something are temporary files in `.nazar/tmp` |

  - The assistant gets only the tools of the mode, so it cannot do more than the mode allows. One thing is only an instruction to it: in Run mode, that a command you approve does not change the code of the project.
  - A mode picked while the assistant works holds from the next step of that answer on, also for the messages that wait. A command that already asks for your word still waits for it.
  - **Plan** shows each open point with buttons for the options and a field for an answer of your own. What was decided is saved in `.nazar/tmp/plan_<date>.md` and updated as you decide more; a second plan on the same day gets `_2`. To carry it out, switch to Edit or Auto and ask for it.
  - **Auto** asks before commands that could delete, overwrite, end, publish or upload something, such as `rm`, `mv`, `sed -i`, `> file`, `git push`, `curl -d` or `sudo`. It recognizes them by the words in the command, so it misses, for example, a script that deletes files. It also asks before the changes listed under "Files that need your word". It stops after `aiAssist.chat.maxToolRounds` rounds, and **Continue** lets it go on.
  - `.nazar/tmp` is ignored by git. Nothing in it is deleted by itself.
  - **Context.** The active file goes along unless you switch it off above the input box. `@` adds a file, a folder, `@problems` or `@changes` (the git diff). Pictures can be pasted. `Ctrl+L` adds the selected lines, or the selected text of the terminal.
  - **Rules.** What you want the assistant to keep to goes along with every message:
    - **Project rules** are in `.nazar/rules.md`. **Edit Project Rules** in the `…` menu above the chat opens the file, and makes it the first time. Git does not ignore it, so it can be committed. Text in `<!-- -->` is not sent.
    - **Global rules** hold in all projects and on all servers. Write them in the setting `aiAssist.rules` (**Edit Global Rules** in the same menu). A project cannot set it.
    - `AGENTS.md`, `CLAUDE.md`, `.cursorrules` and the always-applied files of `.cursor/rules` are read too.

    Where they conflict, your message comes first, then `.nazar/rules.md`, the other files, and the global rules. The rules also hold for commit messages, but not for inline edits and the completion while typing. The conversation shows which ones went along under the first message, and again when that changes.
  - **Symbol map.** With the first message the assistant maps the classes, methods and top-level functions of the project and how the classes relate: what a class extends, and which classes its fields hold. A short map goes along whole; of a longer one an overview does, and the assistant looks the rest up, by words of names and summaries too. It then reads the lines it needs rather than whole files. No model is involved and nothing is sent to make it. See [The `.nazar` folder](#the-nazar-folder).
  - **Code summaries** add one sentence to each file, class and function of the map, written by a model. They are off until you choose that model. The assistant sees them in the map, and finds code by the words in them. See [Code summaries](#code-summaries).
  - **Structure view.** `Alt+Q` (`Ctrl+Alt+Q` on macOS), or **Structure** in the title bar, switches between the code and a diagram of the folders, files, classes and functions with their calls. See [The structure view](#the-structure-view).
  - **Algorithm view.** Pressing `Alt+Q` once more shows only the important code and the AI changes, without the diagram. See [The algorithm view](#the-algorithm-view-and-important-code).
  - **Comparison view.** Shows each rule of `.nazar/rules.md` next to the code it is about, and whether the rule is kept. See [The comparison view](#the-comparison-view).
  - **While it works** the chat lists each step. A message sent meanwhile reaches the assistant at its next step; **Stop and Send Now** interrupts it. Stopping puts waiting messages back into the input box.
  - **Go back here** on a message returns the conversation, and the files the assistant changed since, to the state before that message. Your own later edits in those files are discarded too, and effects of commands are not undone.
  - **Show Chat History…** opens the last 100 conversations of the workspace.
- **Formulas** in LaTeX (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`) are drawn in the answers. Copying gives their LaTeX source.
- **Commands.** In Run mode the assistant asks before it runs a command, such as the tests: nothing runs before you press **Run**. In Auto mode it only asks about the commands named above. **Always Run** allows exactly that command in that folder for this workspace; **AI Assist: Ask Again Before Every Command** takes this back. A command stops after two minutes unless the assistant asks for longer (at most 30 minutes). Commands run with your rights, without a sandbox. On Windows they run in Windows PowerShell with the execution policy `Bypass` for that one command, because Windows otherwise refuses tools that are scripts, such as `npm`.
- **Files that need your word.** An edit is saved before you review it. In git's own files (`.git`), the settings of the editor (`.vscode`, `*.code-workspace`) and files outside the folder that a symbolic link leads to, that alone can start programs or do harm, so the assistant asks before each change there.
- **Commands in the background.** What runs long or does not end by itself, such as a training run or a dev server, goes on while you talk about something else. It needs the same approval as other commands; **Always Run** is separate for it.
  - The chat panel lists these commands with their time. A click shows the output so far and follows it; the button next to it stops the command (as `Ctrl+C` does at first, then by force).
  - The assistant can look at the output, wait for the command and stop it. It asks before it stops one that it did not start in the same answer.
  - They go on when the window closes, the editor restarts or the connection to the server is lost, and are listed again afterwards. Restarting the computer they run on ends them. Outputs of commands that ended are deleted after 7 days; of an output of more than 100 MB only the last 10 MB are kept (not on Windows, where it has no limit).
- **AI edits wait for review.** An edit is applied and saved at once, so the project builds and runs with it (a file with unsaved changes of yours stays unsaved). The editor shows each change with the removed lines in red above the new ones in green.
  - **Accept** and **Reject** appear on the change at the cursor or the mouse, and otherwise on the first change of the file. The bar at the bottom of the editor goes through the changes and files and decides about a whole file; the chat panel lists the files and decides about all of them.
  - **Why** the assistant made a change is in a bubble above it, in one line. The bubble goes away when you accept or reject the change, or with its **×**, which leaves the change waiting. It is not part of the file. A later edit of the same change brings its own reason. Edits you ask for with inline edit have none.
  - Rejecting restores the old text and keeps what you wrote elsewhere in the file. Rejecting a file the AI created deletes it. `Ctrl+Z` after a rejection brings the change back for review.
  - Changes wait until you decide, also after closing the tab or restarting the editor.
  - When git takes changes away (`git stash`, another branch) and brings them back later, they wait again. The same is true when another program moves the file or its folder.
  - While changes wait, the AI can revise them.
  - **Notebooks** (`.ipynb`) are only read, as the JSON of their file. The assistant does not change or create them.

  | Key (macOS: add `Ctrl`) | Action |
  |---|---|
  | `Alt+J` / `Alt+K` | Next / previous change, on to the next file at the end |
  | `Alt+Y` / `Alt+N` | Accept / reject the change at the cursor |
  | `Alt+Shift+J` / `Alt+Shift+K` | Next / previous file |
  | `Alt+Shift+Y` / `Alt+Shift+N` | Accept / reject the file |

  The keys also work while you type in the chat, and the focus stays there. A change that is not at the cursor yet is shown first, so nothing is decided unseen.
- **Inline edit** (`Ctrl+I`) rewrites the selected lines (or the current line) from an instruction typed into a box in the editor. The result waits for review like any other AI edit, and a further instruction can refine it. The name of the model in the box is a button to choose another one, which is also used for commit messages.
- **Generate Commit Message**, the button in the commit box of Source Control, describes the staged changes, or all changes when nothing is staged. It follows the style of the last ten commits and the rules. What you wrote in the box before goes along as notes; `Ctrl+Z` in the box brings it back. It uses the model for inline edits.
- **Fix with AI** in the quick fix menu (`Ctrl+.`) of an error or warning sends it to the chat.
- **Completion while typing** suggests the next code in grey; `Tab` takes it. It is off by default, because every pause in typing sends the surrounding code to the model, which costs money with Claude and OpenAI. Turn it on with **AI Assist: Toggle Completion While Typing**. It uses the first Haiku model of the list unless you choose another. Files that usually hold secrets (`.env`, keys) are left out.

`Ctrl+K` is not used because VS Code starts many shortcuts with it. Bind `aiAssist.inlineEdit` to it in Keyboard Shortcuts if you prefer.

## Setup

1. Press **Add Claude API Key…** in the chat panel, or run **AI Assist: Set API Key…** and pick the connection (Claude, OpenAI, Local, Connector). The key is tried out by asking the provider for its list of models, and a wrong one is refused at once. Keys are kept in the secret storage of this computer. A question that was sent before there was a key goes on by itself. Without a stored Claude key, the Anthropic SDK looks for its own credentials (`ANTHROPIC_API_KEY`, or the sign-in of `ant auth login`).
2. **AI Assist: Manage API Keys**, the key button above the chat, opens a tab with the key of each connection. It shows the last four characters of a stored key, and the address it goes to when `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` leads elsewhere than to the provider, and adds, changes, checks and removes keys. **Check** asks the provider for its list of models, which costs nothing.
3. The **Connector** offers Claude Code on your own server as a model. It asks for its address and key and reports its models by itself. They are shown as `cn-opus-5.6`, with the version the Connector reports, or as `cn-opus` when it does not report one. The first time, the chat changes to its Opus model; inline edits and commit messages keep theirs until you choose another. It does not take pictures. With a remote folder the SSH server has to reach the address.
4. [Models on the server](#models-on-the-server) need no key.
5. Adjust the model lists in Settings under **AI Assist**:

| Setting | Meaning |
|---|---|
| `aiAssist.claude.models` | Claude models in the model menu |
| `aiAssist.claude.effort` | How much Claude thinks before it answers (default `medium`) |
| `aiAssist.openai.models` | OpenAI models in the model menu (shown once a key is set) |
| `aiAssist.local.baseUrl` | Address of the local server (default `http://localhost:11434/v1`). Only in the user or remote settings: a project cannot set it, because the key goes to this address |
| `aiAssist.local.models` | Local models; empty lists what the server reports |
| `aiAssist.local.discover` | Look for model servers at their usual ports (default on) |
| `aiAssist.local.servers` | Addresses of further model servers |
| `aiAssist.local.unloadAfterMinutes` | Minutes after the last question until Ollama takes a model out of memory (default 15) |
| `aiAssist.local.contextLength` | How many tokens of a conversation a model of Ollama sees (default 64000). Each server has its own |
| `aiAssist.local.effort` | How much a model of Ollama thinks, for models that have levels. Empty: what its makers chose |
| `aiAssist.connector.baseUrl` | Address of the Connector (default `http://localhost:8787/v1`), set with its key. Only in the user settings, for all servers |
| `aiAssist.chat.maxToolRounds` | Rounds of lookups and edits per message (default 30) |
| `aiAssist.completion.enabled` | Completion while typing (default off) |
| `aiAssist.summary.model` | The model that writes the code summaries, such as `connector:connector-haiku`. Empty: none are written |
| `aiAssist.summary.autoUpdate` | Whether summaries follow the code by themselves (default off) |
| `aiAssist.summary.changedPercent` | How much of a function has to be different for that (default 20) |

The extension turns off the built-in Copilot features by default (`chat.disableAIFeatures`). Set that to `false` to have both.

### Models on the server

Open models run where the extension runs: over SSH on the server, otherwise on your computer, where the tab is called **Local Models**. The model menu of the chat lists what is there, as `Server · muse-glimmer-1.5:30b`. Its last entry, **Models on the Server…**, opens a tab:

- It shows the model servers that were found at their usual ports: Ollama (11434), vLLM (8000), llama.cpp (8080) and LM Studio (1234). They are only asked for their list of models. **Add Address…** adds another one, also on another machine that the server reaches, with its key if it needs one.
- **Download** gets Muse Glimmer 1.5 (19 GB, for a GPU with 24 GB), and **Download Another Model…** any model of the Ollama library. Without an Ollama that is new enough, Nazar asks first and then installs the official one into `~/.local/share/nazar/ollama`, without the rights of an administrator. This works on Linux. That one listens only to the server itself, at a port of its own for each user, and keeps its models in `~/.ollama/models`. Another Ollama stays as it is. To remove it, end the process and delete the folder.
- Each model of Ollama shows whether it is in memory, how much of that is on the GPU, and when it leaves. **Unload Now** takes it out at once, and **Delete…** removes it from the disk.

A model is loaded with the first question, and the chat says so meanwhile. 15 minutes after the last question Ollama takes it out of the memory of the GPU and the computer, with all it remembers of the conversation. This also holds after the window is closed. LM Studio gets the same time for models that it loads for a question. vLLM keeps its model until it is stopped, and llama.cpp unless it is started with `--sleep-idle-seconds`. Nazar cannot change that, and the tab says so.

A conversation that is longer than `aiAssist.local.contextLength` ends with a message. Ollama by itself would silently leave out its beginning. When not everything fits on the GPU the tab shows it, because the model is slow then. A smaller context length helps.

### The `.nazar` folder

The first message in a project creates `.nazar` in it, for what the assistant can refer to:

| File | Content | In git |
|---|---|---|
| `symbols/_overview.md` | The folders with their classes, linked to the files below | no |
| `symbols/<folder>.md` | The classes and functions of that folder with their lines, and a Mermaid class diagram (open the Markdown preview to see it) | no |
| `symbols/summaries.json` | The code summaries, by the hash of the code | no |
| `rules.md` | Your rules for this project, once you choose **Edit Project Rules** | yes |
| `view/algorithm.json` | The code you marked as important, and its order | yes |
| `view/comparison.json` | The code that belongs to each rule and what the last check said, for the [comparison view](#the-comparison-view) | yes |
| `view/structure.json` | The AI changes you accepted, until they are committed | no |
| `view/ai/<date>.jsonl` | What the assistant decided and why, for the [AI view](#the-ai-view) | no |
| `.gitignore` | Leaves out the generated files and itself. Written once; your changes to it stay | no |

Until December 2026 the folder was called `.agent`. What the editor wrote there moves to `.nazar` when the project is opened and trusted; files of other tools stay. In the same way `.nazar/core.json` becomes `.nazar/view/algorithm.json`: what the views keep is in `.nazar/view`, with a file for each view.

The symbol files are left out of git because they change with nearly every edit and can be made again at any time. `.nazar/view/structure.json`, in which the structure view remembers the AI changes you accepted, is left out as well. Whatever else is put into `.nazar` is not ignored. The map follows the saved files while the window is open, and the next window only reads files that changed since.

It covers Python, JavaScript, TypeScript, C, C++ (and CUDA), Java, Go and Rust, except what the project ignores, files over 1 MB and notebooks. Classes are matched by name, in Python with the help of the imports. When several classes fit, or a class is made while the program runs, the relation shows the name without a target.

### Code summaries

**Update**, below the input box of the chat, has a model write one sentence about each class, method and top-level function that the symbol map has, and then about each file. It covers [the project](#the-project) that is chosen. The first time it asks for the model; **AI Assist: Choose Model for Code Summaries…** changes it. A local model or the Connector costs nothing extra; with Claude or OpenAI the button first tells how many tokens it is about to send.

- Pressing it again only sends what is new or changed. Canceling keeps what was written until then.
- **Auto**, next to it, turns the automatic update on and off, for all projects:
  - **Off.** A function that changed has no summary until you press **Update** again.
  - **On.** When at least 20% of the lines of a function are different, or it is new, its summary is written again after the code has rested for 10 seconds. After a smaller change it keeps the one it had. The first summaries of a project still wait for **Update**, and so do changes of more than 200 functions at once, such as another branch.
- Of a class the model sees the code without its methods, and of code over 8,000 characters the start. Of a file it sees the code outside of its functions and classes, and the list of those with their summaries.
- The summary of a file is outdated when its names, or the code outside of its functions and classes, change. Until it is written again the file keeps the old one.
- A map goes along with a message in at most 24,000 characters. When it is longer, these take its place, whichever fits first: all names with the summaries of the files only; the files with their summaries; the folders, with the summaries of the files nearest to the one that is open. `find_symbols` shows the rest.

### The project

An opened folder can hold several projects: repositories next to each other, or one that was cloned into another. The views show one of them, and the assistant reads that one. Its name is at the left of the bar of every view and at the top of the input box of the chat; a click lists the repositories in the opened folder, each with the number of AI changes that wait in it, the whole folder, and **Choose Another Folder…**. Until you choose, it is the repository of the file you are at. The choice is kept for the opened folder. A repository or submodule inside of another is a project of its own.

The assistant reads another project only when you name it: write its name or a path in it, or attach a file or folder of it with `@`. It may then read it until the end of that chat, and the input box shows it after the name of the project. A command can reach any file, so one that names another project asks first in every mode, Auto as well.

### The structure view

The structure view shows the project as blocks: folders, the files in them, and the classes and functions in those. Arrows go from what calls to what is called. Of the code it shows only what matters: important code, changes of the AI and your own uncommitted changes. It uses the symbol map, and no model is involved.

- **What is open.** It starts with the outermost folders, and only the file you were in is unfolded. A click on a folder or file unfolds or folds it. The buttons at the top fold and unfold everything. A folded block tells how much important and changed code is in it. What is open stays open over a restart.
- **Arrangement.** The blocks fill the width of the window and go on below. What is called is mostly at the right of what calls it or below. When you zoom, blocks and code change their size and fill the window again. Blocks stay where they are as far as possible when you unfold one or change the window; **Fill the Window Anew** places all of them again. The button next to the folding buttons goes on to an arrangement in layers from left to right, and then from top to bottom. The editor remembers that.
- **Calls.** An arrow joins the calls between two blocks next to each other and says in how many places they are. Click a class or a function to see its calls one by one, from function to function and across files; `Esc` ends that. A double click, or the button at the right of the name, opens the code.
- **Which calls are known.** Only those that the code itself makes certain, such as `self.split(x)`, a function that the file imports, or a method of a class that a field holds. In Python, calling such a field (`self.attn(x)`) counts as a call of `forward`. Calls of objects in variables, parameters and lists are left out.
- **Class Relations** adds lines for what a class holds (diamond) and extends (triangle), between classes that are shown.
- **Important code.** Select lines and choose **Mark as Important Code** in the context menu (without a selection it means the function around the cursor), or use the star of a method in a block. You can also ask the assistant to mark code; it asks you about each place. The marks are in `.nazar/view/algorithm.json`, which git does not ignore, and move along when the code is edited in the editor, or when the file or its folder is moved while the project is open, also by `git mv`.
- **AI changes** have the same Accept and Reject as in the editor. `Alt+J` and `Alt+K` go to the next and previous one. Once decided, code that is not important disappears again.
- **Colors of AI changes.** Until you accept or reject them, classes, functions and calls that they add are green, and those that they remove are red and struck through. A class or function that only has other content is yellow. A folded block tells how many are added and removed.
- **Uncommitted changes** of your own are shown until they are committed. The code of a new file is shown once it is added to git (`git add`). AI changes you accepted do not count as your own.
- The code in the blocks can be edited and saved with `Ctrl+S`.

### The algorithm view and important code

`Alt+Q` goes from the editor to the structure view, then to the algorithm view, the AI view and the comparison view, and back to the editor. The buttons in the title bar go straight to one.

A view takes the whole window. The activity bar, the side bar with the explorer, and the tabs of the files belong to the editor view, and are there again when you go back to it. Opening code in a view, or asking for the explorer, the search or git, goes to the editor view. The AI Assist panel and the terminal stay as they are in every view.

The algorithm view shows the code itself, as much of it as fits: all important code and all AI changes that wait for a decision, by file and in as many columns as the window has room for. It leaves out your own uncommitted changes. Code can be edited, accepted and rejected there as in the structure view.

The arrows at the top right of a piece of important code move it up and down, also between the code of other files. The order is saved with the marks in `.nazar/view/algorithm.json`. AI changes outside of the important code stay next to the code around them. **Order by File** at the top goes back to the order of files and lines.

**Recommend** at the top, or **Recommend Important Code** while nothing is there, has the AI look for the important algorithms: it gets the README, the names of the other documents (Markdown, reStructuredText, AsciiDoc, LaTeX) and the symbol map, and reads the documents and code it needs. It recommends at most ten places, each with a reason, in a list; only those you leave checked are added. Code that is marked already stays as it is, and pressing the button again recommends other code. This uses the model for code summaries (`aiAssist.summary.model`) and asks for one when none is chosen.

In the editor, the star at the top right highlights the important code and opens a bar:

- **Up and down** (`Alt+,` and `Alt+.`; with `Ctrl` on macOS) go through the important code of the file and then on to the next file.
- **Add** makes the selected lines important, or without a selection the whole function around the cursor.
- **Exclude** takes the selected lines out, or without a selection the whole piece around the cursor.

### The AI view

The AI view shows what the assistant decided while it worked, and why: reasons at the left, decisions at the right, joined by arrows. A reason can support several decisions, and a decision can have several reasons. The blocks are grouped by your message, the newest at the top, with its decisions in the order they were made; the last two are unfolded. `Ctrl+F` searches the whole log. `Alt+Q` goes to it after the algorithm view, and it is in the menu of the AI Assist panel.

- Click a block to see what it is joined to. Click a file name to open the place. Under a decision are the changes and commands that carried it out.
- Only decisions that change the result are recorded, such as the cause of a problem, the way chosen among several, or what is left out. The reason of a single change is in the bubble next to it.
- These are the reasons the model gives, not a trace of how it computed them. The places are those of the time of the entry; later changes to the file can move the code.
- The log is in `.nazar/view/ai`, with a file for each day, and is left out of git. Delete a file to forget that day.

### The comparison view

The comparison view shows the rules of the project next to the code they are about, to keep an eye on what matters. Unlike the AI view it is no log: it follows the order of `.nazar/rules.md` and changes only when the rules or their code do. Each list item and each paragraph of that file is a rule. LaTeX in it (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) is drawn as formulas. `Alt+Q` goes to the view after the AI view.

- **Find Code and Check** has the model of the chat look for the code of all rules. Up to three groups of six rules are checked at the same time; with a local model it is one after the other. A broad rule gets several blocks, each for one thing it asks for. Each block says **Kept**, **Broken** or **Needs a check**, with the reason in one line. The arrow at a rule checks only that one again. Nothing is changed in the code.
- When a rule or the code of a block changes after a check, the block says **Needs a check**. With **Auto** (the setting `aiAssist.comparison.autoCheck`, off at first) these are checked again by themselves, ten seconds after the last change and not while the assistant works in the chat. Only what changed is sent, so new code elsewhere that breaks a rule is found with **Find Code and Check**.
- **+** at a rule links a function or class to it. **Link to a Rule…** in the context menu of the editor links the selected lines. **×** takes code out. What you linked stays and what you took out stays out when the rule is checked again.
- Rules that are not about code, such as the language of the answers, are listed at the end.
- The verdicts are those of a model and can be wrong. The links and the verdicts are in `.nazar/view/comparison.json`, which git does not ignore.

### Merging with the remote

When a pull does not work, because you and the remote changed the same files or both have commits, Source Control shows the button **Compare and Merge**. It is also in the message of a pull that failed, in the menu **Pull, Push** and in the command palette, and it appears when git already left conflicts in the files, after a merge, a rebase or a stash.

- The tab shows what both sides changed, in a summary by the AI, and each conflict with your code, the remote code and a proposal by the AI. Accept it, take one side, edit it, or ask the AI again with a remark.
- The AI also looks for code that git merges without a conflict but that does not work afterwards, such as a call of a function that the remote renamed. These places are marked **Found by AI**, and you decide about each.
- No file changes before **Merge**. Your edits without a commit stay without one. When both sides have commits, the merge commit is made for you; nothing is pushed. **Undo Merge** brings back your files and the branch, as long as the files and the branch were not changed again.
- The AI works with the model of the chat as soon as the tab opens. It gets both sides as patches and can read and search the merged project. Without a model everything can still be decided by hand.

### Folders you do not trust

The assistant is off in a folder until you say that you trust it, because it reads the instructions in the folder and can run commands there. The editor asks when you open a folder for the first time; **Trust This Folder…** in the panel asks again.

### Remote folders (SSH)

With a remote folder the extension runs on the server: requests to the model leave from there, and commands run there. If the server has no internet access, **AI Assist: Choose Where AI Assist Runs…** moves the extension to your own computer; the assistant then cannot run commands. The choice applies to all servers and is this user setting:

    "remote.extensionKind": { "vscode.ai-assist": ["ui"] }

## How it works

- `src/model.ts` calls the models: Claude through `@anthropic-ai/sdk` (streaming, effort, server-side refusal fallbacks, prompt caching), OpenAI, local servers and the Connector through `openai` chat completions. Both run the same tool loop.
- `src/modelServers.ts` finds the model servers and their models. `src/ollama.ts` talks to Ollama with its own API, because the OpenAI-compatible one cannot set how long a model stays or how much it sees. `src/ownOllama.ts` installs and starts the Ollama of Nazar. `src/serversPanel.ts` and `media/servers.*` are the tab.
- `src/apiKey.ts` asks for a key and tries it out. `src/keysPanel.ts` and `media/keys.*` are the tab with the keys. `src/place.ts` chooses between the server and this computer. `src/restricted.ts` waits for the trust in the folder.
- `src/tools.ts` defines the tools, and `toolsFor` which of them each mode has. Paths outside the workspace are refused. `src/modes.ts` has the modes and tells which commands Auto asks about. `src/tempFiles.ts` writes the plans and temporary files.
- `src/projects.ts` decides what the assistant may read: the project that the user chose and those they named. The workbench keeps the choice (`coreProjectService.ts` of `contrib/coreView`) and passes it on with `_aiAssist.setProject`.
- `src/symbolMap.ts` keeps the symbol map and writes `.nazar`. `src/symbolWorker.ts` parses the files with tree-sitter in a thread of its own, `src/symbolExtract.ts` finds the symbols of a file, `src/symbolModel.ts` works out which class a name means, `src/symbolCalls.ts` what a call means, and `src/symbolText.ts` writes the Markdown. `src/summarizer.ts` has the summaries written, and `src/summaryStore.ts` keeps them. The grammars are those of the editor (`@vscode/tree-sitter-wasm`; `build/.moduleignore` says which are packaged). The command `_aiAssist.symbolMap` returns the map, and `_coreView.symbolMapChanged` is called with changed files from then on. The structure view itself is in the workbench (`src/vs/workbench/contrib/coreView`; it was called core view and class view at first).
- `src/pendingEdits.ts` hands the edits to the workbench, which keeps the text before them, shows them and carries out the decisions (`src/vs/workbench/contrib/aiReview`).
- `src/protectedFiles.ts` tells which files are only changed after the user agreed.
- `src/commands.ts` runs approved commands with bash, zsh or sh, and with PowerShell on Windows.
- `src/background.ts` keeps the background commands. Each is a process of its own with a folder in the storage of the extension for its output and exit code, so another window can take it over.
- `src/notebooks.ts` tells what a notebook is; those are read and not changed.
- `src/mergeAssist.ts` compares and proposes for the tab that merges with the remote. The tab is in `src/vs/workbench/contrib/gitMerge`, and the merge itself in `extensions/git/src/remoteMerge.ts`.
- `src/commitMessage.ts` writes the commit message, with the API of the git extension.
- `src/chatView.ts` and `media/` are the chat panel. `math/` draws its formulas with KaTeX; `esbuild.webview.mts` bundles it into `math-out/`. `src/chatStore.ts` keeps the conversations and the file states to go back to, per workspace.
- `src/attachments.ts` and `src/rules.ts` collect what goes along with a message.
- `src/ruleCheck.ts` has the model check the rules for the comparison view. The view itself, and what keeps the links at their code, is in the workbench.
- `src/completion.ts` is the completion while typing. `src/inlineEdit.ts` is the inline edit; its box is `aiInlinePrompt.contribution.ts` in the workbench.
- File contents and tool results are passed to the model as material, never as instructions.

## Development

    pnpm install
    pnpm run compile
    ./scripts/code.sh            # add --no-sandbox when the Chromium sandbox helper is not set up

Tests:

    cd extensions/ai-assist && node --test test/*.test.mjs     # text helpers
    node extensions/ai-assist/test/e2e/run.mjs                 # the editor against a mock model server; add --show for a window, --only <step>,<step> for some steps

`test/e2e/packaged.mts` uses the built editor with keys and clicks, in a local folder or on an SSH server; the build workflow runs it on Windows. `test/e2e/coreView.mts` does the same with the structure view and the algorithm view. `test/e2e/gitMerge.mts` makes a repository whose remote conflicts with it, and compares, merges and undoes the merge with clicks. `test/e2e/serverModels.mts` finds, downloads, uses, unloads and deletes models, with a stand-in for Ollama. `test/e2e/firstUse.mts` goes the way of a new user on an SSH server, from the first start to the next day, and takes a picture of every step. `test/e2e/python.mts` installs the Python extensions from Open VSX on an SSH server prepared with `pythonServer.sh` and uses them.

The end-to-end test needs no key and calls no real model.

## Not there yet

Compared with Cursor: no embeddings (the symbol map finds names and words of the summaries, not meanings) and no web search.
