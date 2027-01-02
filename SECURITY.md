# Security

## Reporting a vulnerability

Report it in private: open this repository's **Security** tab on GitHub and choose **Report a vulnerability**. Please do not open a public issue for it.

Say which version you run, how you run it (stdio, HTTP, Docker or the desktop extension) and the steps that show the problem. Fixes go into the latest version on npm.

## What the server guards

The server signs in to Docmost as one account and acts for whichever model calls it. Text on a wiki page can steer that model, so the server limits what any call can reach.

- **Docmost only.** Requests go to `DOCMOST_URL` and nowhere else. A redirect is refused, so the login is never sent on to another address.
- **One folder for files.** `upload_attachment`, `import_pages` and `export_pages` read and write only in `DOCMOST_FILES_DIR` (`docmost-files` in the home directory by default). Paths outside it, names that start with a dot, links that lead out of it and the server's own files are refused. A path outside the folder is refused by its name, before it is followed, so a path on another machine is never opened. On Windows, names the system would not keep as written (a colon, a trailing dot or space, a device name such as `NUL`) are refused too. Over HTTP, paths are off until that folder is set.
- **HTTP needs a token.** The server does not start over HTTP without `DOCMOST_MCP_TOKEN`, on loopback too. It refuses requests from another web origin, and on loopback requests for another host name.
- **Settings from the environment.** Only a clone of this repository reads a `.env` file. An installed package does not.
- **A private session file.** The cached Docmost session is written with mode `600` in a folder with mode `700`, and a cache folder owned by another account is not used.
- **Read-only mode.** `DOCMOST_READ_ONLY=true` removes every tool that changes Docmost.

## What it leaves to you

- The model can do whatever the Docmost account can. Use an account with only the access the work needs, and read-only mode when nothing should change.
- The HTTP transport is plain HTTP. Put it behind a TLS proxy before it leaves the machine.
- The client config holds the Docmost password in plain text. Keep that file readable only by you.
