# Bodian reporter

The reporter is a small program that runs on your computer and shows your Claude Code work on your street, the shared
Bodian page your team uses. It watches Claude Code's own transcripts in the folders you allow, and sends the street a
small picture of who is working on what: task titles, tool names, short paths, the model and the status. It never sends
prompts, replies, file contents or command text, and it only reports: the street cannot make it run commands, and it
never changes your project files or lets the street reach your computer. The `connect` command does run `setx` and
PowerShell itself, to save your settings.

A coworker gives you the street's address. It starts with `https://`.

## Before you start

- **Node.js 22 or later.** Check with `node --version`. If it is older, install Node.js from <https://nodejs.org>.
- **A pairing code from the street.** On the street, open the account menu, choose **Your PCs**, then **Connect a PC**,
  then **Show a pairing code**. The code is 8 letters and digits, like `K7QM-2HXD`. It works once, for 10 minutes, and
  goes away when the dialog closes. Type it only into the terminal on your own computer, never into a chat.

## Install

### The quick way

1. On the street, open **Your PCs**, choose **Connect a PC**, and copy the line for your system.
2. Paste it into PowerShell on Windows, or Terminal on macOS or Linux. The line carries your street's address; copy it
   only from that dialog, and never run a line that someone sent you as a link or in a chat. A real line always fetches
   from `https://github.com/LeoBodian/bodian-reporter/releases/` and ends with your own street's address.
3. If Node.js 22 or later is missing, it says so. On Windows, it offers to install Node.js with `winget` and waits for
   your `y`; on macOS or Linux, install Node.js from <https://nodejs.org> and run the line again.
4. It downloads the latest release zip from GitHub and checks it against the SHA-256 written into the installer.
5. It asks you to type the first three groups of the main fingerprint (or the whole of it). It does not show the
   fingerprint: you type it from what the owner gave you, so ask the owner for it directly, in person or in a chat you
   already share, before you start. If it does not match, nothing is installed; stop and ask.
6. It asks for a name for this PC, then for the pairing code. Type the code from the same dialog; it is good once, for
   10 minutes. It then asks which folders this PC may read; answer at the terminal.
7. On Windows, it asks whether to start the reporter when you sign in. Say no if you would rather start it yourself.

The reporter is installed in `~/bodian-reporter` (`%USERPROFILE%\bodian-reporter` on Windows). To start it later, run
`node reporter.js` in that folder, as **Run** below says.

### By hand

Download the first-install zip, `bodian-reporter-<version>.zip`, from the release's assets. Do not use GitHub's "Source
code" zip, which sits on the same page under another name. The zip holds a folder named `bodian-reporter`; extract it
into your own user folder, not a shared one. On Windows, something like `C:\Users\<you>\bodian-reporter` is fine;
elsewhere, `~/bodian-reporter`.

Compare the zip's SHA-256 with the value the owner gives you directly, or with the value the street shows. Check the
file you downloaded:

- **Windows:** `certutil -hashfile <zip> SHA256`
- **macOS or Linux:** `shasum -a 256 <zip>`

A clone also works, but then check out the release tag and make sure its commit hash is the one the owner published.

Before the first run, check the fingerprint (below).

## Connect

In a terminal in that folder:

```bat
node reporter.js connect https://<your street>
node reporter.js connect https://<your street> --name "<PC name>"
```

Run the first line, or add `--name` to choose the name the street shows. The street shows this PC's name beside its
work; without `--name` it uses your computer's name, which may contain your name. Choose a name you are happy for your
team to see.

The command asks for the pairing code without showing it. If it works, it prints `saved. This PC is "<name>" on
<street>`, with the account name if the street sent one. Where the key is saved:

- **Windows:** your user environment variables `BODIAN_HUB_URL` and `BODIAN_HUB_TOKEN` (and `BODIAN_PC_NAME` if you chose
  a name). Programs you run can read them.
- **Elsewhere:** `~/.bodian-hub-env`, with mode 600.

The key only lets this PC report. Disconnect the PC at any time from **Your PCs** on the street.

## Allow your folders

Nothing is read until you say yes. After `connect`, run:

```bat
node reporter.js allow
```

It lists each floor the street is waiting on, with the folders that floor names, and asks before this PC reads any of
them. A floor is read only when every one of its folders was allowed here. The answer must be typed at the terminal; a
`y` piped in from a script is refused.

- `node reporter.js status` lists the street's floors and whether this PC may read each one.
- `node reporter.js forget <building>/<floor>` stops reading and reporting one floor.

Your answers are kept in `~/.bodian-folders.json` on this computer.

## Run

```bat
node reporter.js
```

Keep the window open. The reporter prints `Reporting to <street>. Press Ctrl+C to stop.` and sends a new picture when
the work changes. Press Ctrl+C to stop.

- `"<building>/<floor>" is waiting for your OK: run node reporter.js allow` means a floor the street lists for this PC
  has folders you have not allowed yet. Nothing on that floor is read.
- `This PC was disconnected from the street. Connect it again with: node reporter.js connect https://<street>` means the
  street has ended this PC's key. Connect it again with a new pairing code.
- `The street could not be reached. Trying again shortly.` means the network or the street is down; the reporter keeps
  trying.

## Updates

Update only with:

```bat
node reporter.js update
```

Never use `git pull`; a clone's files are not checked, but the updater is.

Releases are signed by the owner's key, with a backup key that can sign if the main one is lost. This copy checks the
signature, every file, and that the version is newer than the copy you have. Before it installs anything it shows you
who signed it, their fingerprint, the release notes and the file list, and asks. Nothing updates by itself.

A release signed by a key this copy trusts can change which keys sign later releases. The prompt still shows who signed
each update, and the newer copy judges later updates with the keys that release pinned. Check the signer at every prompt.

`node reporter.js fingerprint` shows the keys the copy in use trusts. Every command, `fingerprint` included, hands off to
a newer installed copy first.

## Check the fingerprint

Before the first run, and whenever the owner announces a new key, run:

```bat
node reporter.js fingerprint
```

Each key is printed as ten groups of four characters. What it prints must match what the owner tells you directly, in
person or in a chat you already share. The street's page is a second check. Any disagreement between the three means
stop and ask; do not run the reporter.

Values written on GitHub, in this README or in release notes, are for convenience only, not a check: an account
takeover could change them. For convenience, the values published with this release are:

| Key | Fingerprint |
|---|---|
| main | `R6k6-hRDS-jSfB-iXyN-Sz86-0vwF-0SPS-PPpf-JT4w-cwXy` |
| backup | `obRL-xEEk-OjG3-NvP1--UG7-CyAm-oXy6-t0da-7Izr-jyFB` |

The SHA-256 of each release zip is not written here, because this file is inside the zip: the owner gives it to you
directly, and the street's page shows it.

## Privacy

What goes to the street: the PC name you chose (or your computer's name), and each allowed floor's picture: task titles,
tool names, short file paths, the model, the status and small counts. A picture with no change is sent again about every
10 seconds, so the street can tell a quiet PC from a stopped one.

What never goes: prompts, replies, file contents, command text, or anything from a floor you did not allow. The
reporter reads the Claude Code transcripts for the allowed folders.

The pairing code and the key are never printed.

## Uninstall

1. Stop the reporter (Ctrl+C) and delete the folder you installed it in.
2. If the quick way made a shortcut, delete `Bodian reporter.lnk` from your Startup folder: press Win+R, type
   `shell:startup`, and delete it there. Otherwise Windows still tries to start the reporter at every sign-in.
3. Delete the versions folder: `%LOCALAPPDATA%\bodian-reporter` on Windows, `~/.local/share/bodian-reporter` elsewhere.
4. Remove `BODIAN_HUB_URL` and `BODIAN_HUB_TOKEN` (and `BODIAN_PC_NAME` if you set one) from your environment, or delete
   `~/.bodian-hub-env`.
5. Delete `~/.bodian-folders.json` on this computer.
6. On the street, open **Your PCs** and disconnect this PC.

## License

MIT. See `LICENSE`.
