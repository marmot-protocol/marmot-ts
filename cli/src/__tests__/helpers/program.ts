import { CommanderError } from "@commander-js/extra-typings";
import type { Input } from "../../contract.js";
import { createProgram } from "../../program.js";

/** Parses a command line into the command it would run, without a daemon. */
export async function parse(argv: string[], stdin = ""): Promise<Input> {
  let input: Input | undefined;
  const program = createProgram({
    run: async (parsed) => {
      input = parsed;
    },
    readStdin: async () => stdin,
    output: { writeOut: () => {}, writeErr: () => {} },
  });
  await program.parseAsync(argv, { from: "user" });
  if (!input) throw new Error(`No command ran for: ${argv.join(" ")}`);
  return input;
}

/** The text `marmots ...argv --help` prints. */
export async function help(argv: string[] = []): Promise<string> {
  let text = "";
  const program = createProgram({
    run: async () => {},
    readStdin: async () => "",
    output: { writeOut: (str) => (text += str), writeErr: () => {} },
  });
  try {
    await program.parseAsync([...argv, "--help"], { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError) || error.exitCode !== 0) throw error;
  }
  return text;
}
