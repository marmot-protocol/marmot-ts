# Marmots CLI

`@internet-privacy/marmots-cli` provides `marmots` and its profile daemon,
`marmotsd`. Use Node.js 22.13 or newer for built-in SQLite support.

Install it from npm:

```sh
npm install --global @internet-privacy/marmots-cli
marmots --help
```

Or download a standalone `marmots` executable for Linux or macOS, which needs
no Node.js, from the
[latest GitHub release](https://github.com/marmot-protocol/marmot-ts/releases/latest)
and check it against `SHA256SUMS`.

To run it from a clone of the repository, from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm cli --help
node cli/dist/marmotsd.js --help
```

`pnpm cli` compiles the library and the CLI incrementally, then runs `marmots`
with any arguments forwarded. It builds `cli/dist`, so `marmotsd` can be run
directly afterwards; use `pnpm build:cli` for a full clean rebuild.

See the [CLI walkthrough](https://github.com/marmot-protocol/marmot-ts/blob/master/docs/guide/cli.md)
for profile setup, invitations and message watching.
