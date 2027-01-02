<p align="center">
  <img src="resources/linux/code.png" width="112" alt="Nazar icon">
</p>

<h1 align="center">Nazar</h1>

<p align="center">
  A light code editor where you review what the AI writes.<br>
  Works on Linux servers over SSH, with your own API key or a local model.
</p>

<p align="center">
  <a href="https://github.com/claviclecrusher/Nazar/releases/latest"><b>Download for Windows</b></a> ·
  <a href="#get-started">Get started</a> ·
  <a href="extensions/ai-assist/README.md">AI Assist manual</a> ·
  <a href="#build-from-source">Build from source</a>
</p>

![An AI change under review: removed lines in red, new lines in green, and the reason above each change](.github/readme/review.png)

Nazar is a fork of [Visual Studio Code](https://github.com/microsoft/vscode). The editor, the terminal, the debugger and Git work as you know them. What Nazar adds is an AI assistant whose work you can check, and views that show what a change means for the whole project.

- **You decide about every AI change.** Each one waits in the editor with Accept, Reject and the reason for it.
- **You see the project, not only the file.** Five views show the code, its structure, its important parts, the decisions of the AI, and whether your rules are kept.
- **SSH is built in.** The servers of your SSH configuration are on the start page, one click away.
- **Your keys, your models.** Use Claude, OpenAI, a local model or Claude Code on your own server. Requests go straight to the one you chose.

## Review AI changes

The assistant writes its changes into your files at once, so you can build and run them before you decide. The old text is kept until you do.

- A bubble above each change says in one line why it was made.
- Accept or reject a single change, a file, or everything.
- Rejecting keeps what you wrote elsewhere in the file. `Ctrl+Z` brings a rejected change back.
- Changes wait for you after a restart, and also after `git stash` or a switch of branches.

| Key | Action |
|---|---|
| `Alt+J` / `Alt+K` | Next / previous change |
| `Alt+Y` / `Alt+N` | Accept / reject the change |
| `Alt+Shift+J` / `Alt+Shift+K` | Next / previous file |
| `Alt+Shift+Y` / `Alt+Shift+N` | Accept / reject the file |

## Five views of your code

The buttons in the title bar switch the whole window to a view, and `Alt+Q` goes from one to the next. The file explorer, the search, git and the tabs belong to the editor view, so the other views have the window for themselves. The assistant and the terminal stay open in all of them.

### Structure: where a change lands

Folders, files, classes and functions are blocks, and arrows show the calls between them. New code is green, removed code is red, and edited classes are yellow. You can accept, reject and edit right in the blocks.

![The structure view: LayerNorm in red is replaced by RMSNorm in green, with the calls from Block](.github/readme/structure.png)

The arrows come from reading the code, without a model. Only calls that the code makes certain are drawn.

### Algorithm: only the code that matters

Mark the lines that carry the idea of your project, such as the attention or the training step. This view shows them next to each other, together with the AI changes that wait. You choose the order of the marked blocks. The marks are saved in the project, so you can commit them.

![The algorithm view: marked code from three files and the waiting AI changes in two columns](.github/readme/algorithm.png)

### AI: what was decided, and why

Each decision of the assistant is joined to the reasons it rests on, with links to the code. It is a log you can go back to later.

![The AI view: reasons on the left, decisions on the right, joined by arrows](.github/readme/ai-view.png)

### Comparison: your rules next to the code

Each rule in `.nazar/rules.md` stands next to the code it is about. The AI finds that code and says for each piece whether the rule is kept, broken or needs a check, and you can add and remove code yourself. When a rule or its code changes, it is marked for another check.

![The comparison view: rules on the left, the code of each on the right with whether the rule is kept](.github/readme/comparison.png)

The fifth view is the editor itself.

## An assistant with clear limits

The mode below the chat box sets what the assistant may do. It only gets the tools of that mode.

| Mode | Changes code | Runs commands | Use it to |
|---|---|---|---|
| **Ask** | No | No | Understand the code. The places it talks about are highlighted |
| **Plan** | No | No | Settle the open points before any code is written |
| **Edit** | For your review | No | Change the code |
| **Run** | No | After you approve each one | Run tests, scripts and training |
| **Auto** | Yes, reviewable afterwards | Yes, asks before risky ones | Hand over a whole task |

<img src=".github/readme/plan.png" width="292" align="right" alt="Plan mode corrects an assumption and asks a question with two options">

**Plan** checks your request against the code. It says where you misunderstand the code, and asks about each open point with options to choose from. The result is saved as a plan that Edit or Auto can carry out.

**Auto** changes, runs and repeats until the task is done. It asks before commands such as `rm`, `git push` or `sudo`. It knows them by their words, so it can miss a script that does the same. Commands run with your rights and without a sandbox.

There is more in the [AI Assist manual](extensions/ai-assist/README.md):

- **Inline edit** (`Ctrl+I`) rewrites the selected lines.
- **Long commands** such as a training run go on in the background, even when the window closes or the connection drops.
- **Commit messages** are written from your changes, in the style of your last commits.
- **Symbol map** gives the assistant the classes and functions of the project. One-line summaries by a model can be added.
- **Rules** tell the assistant how you want things done, for one project (`.nazar/rules.md`) or for all of them. `AGENTS.md`, `CLAUDE.md` and Cursor rules are read too.
- **Completion while typing** is there too. It is off by default, because it sends code to the model at every pause.

<br clear="right">

## Work on a server over SSH

![The start page with two servers of the SSH configuration](.github/readme/start.png)

Click a server on the start page, or type an address with **Connect to Server...**. Nazar installs its server part by itself on the first connection. Files, terminals, extensions and the assistant then run on the server.

- When the connection drops, the window reconnects and your terminals are still running.
- The server does not need internet access for the installation. Nazar can download the files and copy them over.
- The server has to be x64 or arm64 Linux with glibc 2.28 or later, such as Ubuntu 20.04, Debian 10 or RHEL 8.

The assistant sends its requests from the server. If the server has no internet access, **AI Assist: Choose Where AI Assist Runs…** moves the assistant to your computer. It cannot run commands there. More is in the [SSH manual](extensions/open-remote-ssh/README.md).

## Get started

1. Download `NazarUserSetup-x64-….exe` from the [latest release](https://github.com/claviclecrusher/Nazar/releases/latest) and run it. The installer is not code-signed, so Windows may warn you. Choose **More info**, then **Run anyway**.
2. Open a folder, or connect to a server.
3. Open the chat with `Ctrl+Alt+I` and choose a connection:

| Connection | What you need |
|---|---|
| **Claude** | An Anthropic API key |
| **OpenAI** | An OpenAI API key, and the model names in the settings |
| **Models on the Server** | Nothing. Over SSH they run on that server, otherwise on your computer. Nazar finds Ollama, vLLM, llama.cpp and LM Studio there, or installs Ollama on Linux and downloads a model such as Muse Glimmer 1.5 |
| **Connector** | The address and key of a Connector, which offers Claude Code on your own server as a model |

A model that runs on the server leaves its memory 15 minutes after the last question. The other providers bill you for what you use. Keys are kept in the secret storage of your computer.

When a new version is out, Nazar offers it at the start and installs it with one click.

**Other systems.** The releases have an installer for Windows x64 only. For Linux, [build from source](#build-from-source). There are no macOS builds, and Nazar is not tested there.

## How it differs from VS Code

- Extensions come from [Open VSX](https://open-vsx.org), not from the Microsoft Marketplace. Some Microsoft extensions, such as Pylance, are not there.
- Copilot features are switched off by default.
- The structure, algorithm, AI and comparison views are part of the editor, not an extension.
- Nazar has its own releases and does not follow the monthly updates of VS Code.

Compared with Cursor, two things are missing: search by meaning (embeddings) and web search.

## Your project folder

With your first message, Nazar creates a `.nazar` folder in the project. It holds your marks, your rules and the code linked to them, the plans, the symbol map and the log of the AI view. The marks, the rules and their links can be committed. The other files that Nazar writes there are ignored by Git. [The manual](extensions/ai-assist/README.md#the-nazar-folder) lists every file.

## Build from source

You need Git, the Node.js version in [`.nvmrc`](.nvmrc), pnpm, Python and a C++ compiler. On Ubuntu or Debian, install the libraries first:

```bash
sudo apt-get install build-essential pkg-config libx11-dev libxkbfile-dev libsecret-1-dev libkrb5-dev
```

Then build and start the editor:

```bash
git clone https://github.com/claviclecrusher/Nazar.git
cd Nazar
pnpm install
pnpm run compile
./scripts/code.sh        # Windows: .\scripts\code.bat
```

The tests of the assistant run against a mock model and need no key:

```bash
node extensions/ai-assist/test/e2e/run.mjs
```

The [Nazar Build](.github/workflows/buzzsquig-build.yml) workflow makes the Windows installer, the Linux packages and the SSH server, and tests the Windows build against a real SSH server.

| Folder | Content |
|---|---|
| [`extensions/ai-assist`](extensions/ai-assist) | The assistant: chat, modes, models, symbol map |
| [`extensions/open-remote-ssh`](extensions/open-remote-ssh) | The SSH connection |
| [`src/vs/workbench/contrib/aiReview`](src/vs/workbench/contrib/aiReview) | The review of AI changes in the editor |
| [`src/vs/workbench/contrib/coreView`](src/vs/workbench/contrib/coreView) | The structure, algorithm, AI and comparison views |

Found a bug or missing something? [Open an issue](https://github.com/claviclecrusher/Nazar/issues/new).

## License and credits

Nazar is under the [MIT license](LICENSE.txt). It is built on [Visual Studio Code](https://github.com/microsoft/vscode) by Microsoft and [Open Remote - SSH](https://github.com/jeanp413/open-remote-ssh) by jeanp413, both under the MIT license. Nazar is an independent project and is not affiliated with Microsoft.
