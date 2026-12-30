![Trosip](https://raw.githubusercontent.com/saad-devx/trosip/main/trosip.webp)

# trosip

[![npm version](https://badge.fury.io/js/trosip.svg)](https://badge.fury.io/js/trosip)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/node/v/trosip.svg)](https://nodejs.org)
[![Platform Support](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue.svg)](#platform-setup)

Trosip saves your repository's work as snapshots in compressed and encrypted form and lets you restore across the repositories and different machines easily with P2P functionality.

- `tro` saves every uncommitted change in your project.
- `sip` restores it: in the same folder, in another copy, or on another machine.
- `trosip` holds the settings. You do not need it to start.

Snapshots stay on your computer, and sync with your own MongoDB database if you
want. They are compressed, encrypted, and identical content is stored only once.
There is no account and no server to set up.

## Install

Needs Node.js 22.15 or newer, and git.

```sh
npm install -g trosip
```

## Use

```console
$ tro
--------------------
Saved x7def10 login-page@1 (12 KB)
  3 changed, 1 new
  1 ignored by git: .env
  Skipped folders: node_modules

ID copied. Restore with: sip x7def10

$ sip x7def10
--------------------
Restored x7def10 login-page@1
  3 updated: src/app.js, src/cart.js, src/price.js
  2 added: .env, src/login.js
  1 changed in staging: src/app.js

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

Code copied. It works once, while this waits. Press Ctrl+C to stop.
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
  works from any folder. With a database, it is the same on all your computers.
  A snapshot sent with `tro -s` gets another id on the other machine.
- `tro` copies the id to the clipboard, and `tro -s` copies the code. In the list
  of `sip`, Enter restores a snapshot and Space only copies its id. On Linux,
  copying needs `wl-copy`, `xclip` or `xsel`.
- Names work in place of ids too. Each name has its own versions in each
  project: `login-page@1`, `login-page@2`. If nothing changed since the last
  one, no new one is saved.
- The flags of `tro` can be combined: `tro before-refactor -x .env -s`. The name
  goes first, because everything after `-i` or `-x` belongs to that flag.
- Every command shows its help with `-h` and its version with `-v`.

## Settings

| Command                         | What it does                             |
| ------------------------------- | ---------------------------------------- |
| `trosip`                        | Show all settings                        |
| `trosip exclude ".env,*.pem"`   | Never save or restore these              |
| `trosip include certs`          | Always save this folder, also if ignored |
| `trosip store D:/snapshots`     | Keep snapshots in another folder         |
| `trosip remote "mongodb://..."` | Sync them with a MongoDB database        |
| `trosip remote off`             | Stop syncing, until `trosip remote on`   |
| `trosip sync`                   | Sync once, also with the remote off      |
| `trosip store off`              | Keep them only in the database           |
| `trosip relay off`              | Send only inside the same network        |
| `trosip <setting> default`      | Go back to the default                   |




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
- It restores into the project you are in. Files are saved with their path inside
  the project, so this can be in another folder or on another machine. Git
  remotes and commits show that it is the same project.
- If the snapshot is from another project, it asks first. If the folder where it
  was saved is on this computer, you can choose that one too. With `-y`, it goes
  into the project you are in.

In a script, nothing is asked. The command stops and names the option that
answers the question, such as `-y`.

## Where snapshots are stored

In `.trosip` in your home folder. To keep new ones somewhere else, name a new or
empty folder:

```sh
trosip store D:/snapshots
```

Snapshots that you saved before stay where they are, and `trosip store default`
goes back to them. The backups for `sip undo` always stay on your computer.
Snapshots stay until you delete them.

### Sync your computers

Run the same command on each computer, with the address of your own MongoDB
database:

```sh
trosip remote "mongodb+srv://user:password@cluster0.example.net/trosip"
```

- `tro` saves on your computer, shows the id, and then uploads. If you stop it or
  are offline, the next `tro`, `sip` or `trosip sync` uploads the rest.
- `sip` lists the snapshots of all your computers, and downloads one when you
  restore it. Offline, it works with what is on this computer.
- `sip -d` deletes a snapshot on all your computers.
- The snapshots that you have already are uploaded too. `trosip remote default`
  ends the sync and keeps what is on this computer.

### Use only one of them

With a database, snapshots are on your computer and in the database. You can
turn one of the two off. This turns the other one on, if it was off.

- `trosip remote off` keeps new ones only on this computer. `trosip sync` then
  syncs once, and `trosip remote on` starts again. If you restore a snapshot
  that is only in the database, it is still downloaded.
- `trosip store off` keeps them only in the database. `tro` still saves here
  first and shows the id, but deletes the content after the upload. Offline,
  `sip` shows the list, but can only restore what is not uploaded yet.
  `trosip store on` keeps new ones here again.

### Encryption

Every store has its own key. It is a file in `.trosip/keys`, outside the store:

- The encryption protects a store in a database, on another drive or in a
  backup. It does not protect against someone who can read your home folder. The
  password of a database is there too, in `.trosip/config.json`.
- A database also holds its key, locked with the password in the address. Anyone
  who has this address can read your snapshots, so use a long, generated
  password.
- If you change that password, run `trosip remote` with the new address on a
  computer that already uses the database. After that, new ones can join.
- A folder, or a database without a password, can only be read with the key
  file. Keep a copy of `.trosip/keys` to be able to read it after a lost disk.

## Limits

- A snapshot holds changes, not the whole project. The other copy needs the
  same commit. `sip` tells you if it does not have it.
- During a merge conflict, the staging area is neither saved nor changed.
- Submodules and other repositories inside the project are skipped.
- With Git LFS, a version that was staged and then edited again is saved only as
  its LFS pointer.
- On Windows, some versions of Node.js, such as 22.22.3, have a bug: a
  `mongodb+srv` address fails with `querySrv ECONNREFUSED`. Use another version,
  or the `mongodb://` address of your cluster.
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
| `src/sync.js`             | Syncs this computer with a database          |
| `src/git.js`              | Everything that runs git                     |
| `src/config.js`           | What `trosip` does: the settings             |
| `src/logger.js`           | All messages, questions and help texts       |
| `src/helpers.js`          | Names, errors, paths, patterns, files, locks |

The command names are set only in `bin` in `package.json`. All messages follow.

## License

MIT
