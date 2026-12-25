# trosip

[![npm version](https://badge.fury.io/js/trosip.svg)](https://badge.fury.io/js/trosip)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/node/v/trosip.svg)](https://nodejs.org)
[![Platform Support](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue.svg)](#platform-setup)

Trosip saves your repository's work as snapshots in compressed and encrypted form and lets you restore across the repositories and different machines easily with P2P functionality.

- `tro` saves every uncommitted change in your project.
- `sip` restores it: in the same folder, in another copy, or on another machine.
- `trosip` holds the settings. You do not need it to start.

Snapshots stay on your computer, or in your own MongoDB database. They are
compressed, encrypted, and identical content is stored only once. There is no
account and no server to set up.

## Install

Needs Node.js 22.15 or newer, and git.

```sh
npm install -g trosip
```

## Use

```console
$ tro
--------------------
Saved x7def10 login-page@1: 3 changed, 1 new, 1 ignored (12 KB)
Includes files that git ignores: .env
Skipped ignored folders: node_modules
Restore with: sip x7def10

$ sip x7def10
--------------------
Restored x7def10 login-page@1 in C:\work\shop
  3 updated: src/app.js, src/cart.js, src/price.js
  2 added: .env, src/login.js
  1 changed in the staging area: src/app.js
Undo with: sip undo
```

### Send to another machine

Both machines need trosip and an internet connection. They can be in different
networks.

```console
$ tro -s
...
On the other machine, run:

  sip t011eb48d64001a8c5486ac449b96bd4b9c657563312d3154f7

The code works once, while this waits. Press Ctrl+C to stop.
```
The machines connect directly if they can, and otherwise through a free public relay of `iroh`. The relay sees your IP address, but not your data, and can be slow with large files. With trosip relay off, none is used, and both machines must be in the same network.

- Anyone with the code can receive the snapshot, so keep it private.
- If the connection breaks, run the same sip command again to continue.


## Commands

| Command                  | What it does                                    |
| ------------------------ | ----------------------------------------------- |
| `tro`                    | Save every change, named after the branch       |
| `tro before-refactor`    | Save under this name                            |
| `tro -i src/app.js docs` | Save only these files and folders               |
| `tro -x ".env,*.log"`    | Save, but leave these out                       |
| `tro -s`                 | Save, and send it to another machine            |
| `tro -s x7def10`         | Send a snapshot that was saved before           |
| `sip`                    | List the snapshots of this project and pick one |
| `sip x7def10`            | Restore the snapshot with this id               |
| `sip x7def10 src/app.js` | Restore only these files and folders            |
| `sip x7def10 -x .env`    | Restore, but leave these out                    |
| `sip login-page`         | Restore the newest version of this name         |
| `sip login-page@1`       | Restore this version                            |
| `sip <code>`             | Receive a snapshot from another machine         |
| `sip undo`               | Undo the last restore, then the one before it   |
| `sip -d x7def10`         | Delete a snapshot                               |
| `sip -a`                 | List the snapshots of all projects              |

- Every snapshot gets an id, such as `x7def10`. It is unique in your store, and
  works from any folder. On another machine, the same snapshot gets another id.
- Names work in place of ids too. Each name has its own versions in each
  project: `login-page@1`, `login-page@2`. If nothing changed since the newest
  version, no new one is saved.
- The flags of `tro` can be combined: `tro before-refactor -x .env -s`. The name
  goes first, because everything after `-i` or `-x` belongs to that flag.
- Every command shows its help with `-h` and its version with `-v`.

## Settings

| Command                        | What it does                             |
| ------------------------------ | ---------------------------------------- |
| `trosip`                       | Show all settings                        |
| `trosip exclude ".env,*.pem"`  | Never save or restore these              |
| `trosip include certs`         | Always save this folder, also if ignored |
| `trosip store D:/snapshots`    | Keep snapshots in another folder         |
| `trosip store "mongodb://..."` | Keep them in a MongoDB database          |
| `trosip relay off`             | Send only inside the same network        |
| `trosip <setting> default`     | Go back to the default                   |

`exclude` and `include` add to what is in their lists already. To set them for
everyone who works on a project, add `.trosip.json` to it:

```json
{ "exclude": [".env"], "include": ["certs"] }
```

A pattern without `/` matches at any depth. `*` matches within one folder and
`**` across folders. Commas and spaces separate patterns, so write `?` for a
space in a name.

## Saving Strategy

- Changed, new and deleted files of any type.
- The staging area, also if a file was edited or deleted after it was staged.
- Files that git ignores, such as `.env`.
- Not ignored folders, such as `node_modules` or `dist`. `tro` names the ones
  it skipped.
- Never the `.trosip` folder, so a key cannot end up in a snapshot.

Outside a git repository, say what to save: `tro -i notes.txt`, or `tro -i .` for
the whole folder.

## Restore Strategy

- What was staged is staged again, and the rest is not. In a clean copy at the
  same commit, `git status` then shows the same as when you saved.
- It asks before it replaces content that is neither the committed version nor
  part of the snapshot.
- It makes a backup of what it replaces, also of your own uncommitted edits.
  With `sip undo`, exactly these files are again as they were just before the
  restore, and so is what was staged. No other file is touched, and nothing like
  `git stash` or `git reset` is used.
- If you edited a restored file since then, `sip undo` asks first.
- If one file cannot be written, the files that were already written are put
  back.
- It never writes a file outside the project or into `.git`.
- It asks where to restore if you are not in the project of the snapshot.

In a script, nothing is asked. The command stops and names the option that
answers the question, such as `-y`.

## Where snapshots are stored

In `.trosip` in your home folder. To keep new ones somewhere else, name a new or
empty folder, or a MongoDB database:

```sh
trosip store D:/snapshots
#or
trosip store "mongodb+srv://user:password@cluster0.example.net/trosip"
```

Snapshots that you saved before stay where they are, and `trosip store default`
goes back to them. The backups for `sip undo` always stay on your computer.
Snapshots stay until you delete them.

Every store has its own key. It is a file in `.trosip/keys`, outside the store:

- The encryption protects a store in a database, on another drive or in a
  backup. It does not protect against someone who can read your home folder. The
  password of a database is there too, in `.trosip/config.json`.
- Without the key, the snapshots cannot be read. Keep a copy of `.trosip/keys`
  if you need them to survive a lost disk.
- To use one database from two computers, run the same `trosip store` command on
  both. The second one tells you which key file to copy from the first.

## Limits

- A snapshot holds changes, not the whole project. The other copy needs the
  same commit. `sip` tells you if it does not have it.
- During a merge conflict, the staging area is neither saved nor changed.
- Submodules and other repositories inside the project are skipped.
- With Git LFS, a version that was staged and then edited again is saved only as
  its LFS pointer.
- Sharing works on Windows, macOS, Linux, FreeBSD and Android, on the
  processors that iroh supports. Everything else works wherever Node.js runs.

If PowerShell refuses to run the commands, scripts are disabled on that
computer. Add `.cmd` to each command, as in `tro.cmd`, or allow scripts with
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

## Development

```sh
npm install
npm test
```

The tests for MongoDB need `mongod` on the computer and are skipped without it.
They start their own server with a temporary folder.

| File                      | Content                                      |
| ------------------------- | -------------------------------------------- |
| `bin/`, `src/cli.js`      | Start of the commands, and their options     |
| `src/out.js`, `src/in.js` | What `tro` and `sip` do                      |
| `src/capture.js`          | Finds and stores the changes                 |
| `src/restore.js`          | Compares, backs up, writes and undoes        |
| `src/share.js`            | The code, the connection and the transfer    |
| `src/vault.js`            | Compression, encryption, deduplication       |
| `src/storage.js`          | Where the encrypted bytes are kept           |
| `src/git.js`              | Everything that runs git                     |
| `src/config.js`           | What `trosip` does: the settings             |
| `src/logger.js`           | All messages, questions and help texts       |
| `src/helpers.js`          | Names, errors, paths, patterns, files, locks |

The command names are set only in `bin` in `package.json`. All messages follow.

## License

MIT
