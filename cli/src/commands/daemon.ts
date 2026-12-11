import { resolve } from "node:path";
import { Option } from "@commander-js/extra-typings";
import type { LifecycleCommand } from "../contract.js";
import { family, type CommandContext } from "../context.js";

/** `marmots daemon …`: the profile daemon the other commands talk to. */
export function daemonCommand(context: CommandContext) {
  const daemon = family(
    "daemon",
    "Manage the profile daemon that keeps the signer, relays and groups live.",
  );
  const lifecycle = (
    name: string,
    description: string,
    command: LifecycleCommand,
  ) =>
    daemon
      .command(name)
      .description(description)
      .addOption(
        new Option(
          "--media-key-file <path>",
          "Encrypt the media cache with the key in PATH",
        ).argParser((path) => resolve(path)),
      )
      .action(({ mediaKeyFile }, command_) =>
        context.request(command_, {
          command,
          params: mediaKeyFile === undefined ? {} : { mediaKeyFile },
        }),
      );
  lifecycle(
    "start",
    "Start the daemon in the background (no-op when running)",
    "daemon.start",
  );
  lifecycle("run", "Run the daemon in the foreground", "daemon.run");
  lifecycle("restart", "Restart the daemon", "daemon.restart");
  daemon
    .command("stop")
    .description("Stop the daemon")
    .action((_options, command) =>
      context.request(command, { command: "daemon.stop", params: {} }),
    );
  daemon
    .command("status")
    .description("Show daemon status without starting it")
    .action((_options, command) =>
      context.request(command, { command: "daemon.status", params: {} }),
    );
  return daemon.addHelpText(
    "after",
    `
Other commands start the daemon when it is not running; status only reports and never starts it.
Commands warn on stderr when the daemon is from an older build; restart loads the current one.
The daemon writes diagnostics to daemon/daemon.log in the profile directory.
The media cache (media/ in the profile directory) is unencrypted by default, like the
profile database. To encrypt it at rest, start the daemon with --media-key-file PATH
(32 raw bytes or 64 hex characters in a file only you can read), or with
MARMOTS_MEDIA_KEY_FILE=PATH or MARMOTS_MEDIA_PASSPHRASE set in the environment of the
command that starts it. The passphrase stretches into a key with a random salt kept in
media/.key-salt. Once encrypted, the daemon refuses to start without the same key;
restart reuses a running daemon's key file unless the environment names a key, and
refuses before stopping the daemon when its passphrase is missing; start does not
change a running daemon's key. Turning encryption on deletes media
cached before; to change or drop the key, stop the daemon and remove media/.
status reports mediaCache.encrypted.`,
  );
}
