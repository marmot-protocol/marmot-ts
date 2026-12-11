import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Expands a leading `~` to the user's home directory. */
export function expandHome(path: string): string {
  const home = process.env.HOME;
  if (!home) return path;
  if (path === "~") return home;
  if (path.startsWith("~/")) return `${home}${path.slice(1)}`;
  return path;
}

/**
 * Splits text into words the way a shell would: spaces separate words, and
 * quotes or a backslash keep a space inside one. Pasted or dragged-in paths
 * (`'/home/me/My photo.png'`) come out whole.
 */
export function splitWords(text: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === "\\" && i + 1 < text.length) {
      word += text[++i];
      inWord = true;
    } else if (/\s/.test(char)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += char;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/**
 * Reads the argument of `/attach`: file paths, then optionally ` -- ` and a
 * caption (`/attach ~/a.png ~/b.pdf -- the plans`).
 */
export function parseAttachArgs(arg: string): {
  paths: string[];
  caption: string;
} {
  const match = /^(.*?)(?:^|\s)--(?:\s+(.*))?$/s.exec(arg);
  const paths = splitWords(match ? match[1] : arg).map(expandHome);
  return { paths, caption: match?.[2]?.trim() ?? "" };
}

/** Puts a backslash before spaces, quotes and backslashes in a path. */
function escapePath(path: string): string {
  return path.replace(/([\s'"\\])/g, "\\$1");
}

/**
 * Completes the last path in an `/attach` (or `/file`) draft, the way a shell
 * does on Tab: a single match is filled in (with a `/` after a folder),
 * several are filled in as far as they agree. Returns null when there is
 * nothing to complete. Hidden files are only offered once a `.` is typed.
 */
export function completeAttachDraft(draft: string): string | null {
  const command = /^\/(?:attach|file)\s+/i.exec(draft);
  if (!command || /\s--(\s|$)/.test(draft)) return null;
  // The last word starts after the last space that isn't backslash-escaped.
  const rest = draft.slice(command[0].length);
  const start = rest.search(/(?:[^\\\s]|\\.)*$/);
  const typed = rest.slice(start);
  const [partial = ""] = splitWords(typed);
  if (partial === "~") return `${draft}/`;
  const expanded = expandHome(partial);
  const slash = expanded.lastIndexOf("/");
  const dir = slash >= 0 ? expanded.slice(0, slash + 1) : "./";
  const prefix = expanded.slice(slash + 1);

  let names: string[];
  try {
    names = readdirSync(dir).filter(
      (name) =>
        name.startsWith(prefix) && (prefix.startsWith(".") || name[0] !== "."),
    );
  } catch {
    return null;
  }
  if (names.length === 0) return null;

  let completion = names.reduce((common, name) => {
    let i = 0;
    while (i < common.length && common[i] === name[i]) i++;
    return common.slice(0, i);
  });
  if (names.length === 1) {
    try {
      const isDir = statSync(join(dir, completion)).isDirectory();
      completion += isDir ? "/" : " ";
    } catch {
      // A broken link: complete the name only.
    }
  }
  if (completion === prefix) return null;
  // Keep what the user typed for the folder (`~/`, `../`), add the rest.
  const typedDir =
    slash >= 0 ? partial.slice(0, partial.lastIndexOf("/") + 1) : "";
  const tail = completion.endsWith(" ") ? " " : "";
  const name = tail ? completion.slice(0, -1) : completion;
  return (
    draft.slice(0, command[0].length + start) +
    escapePath(typedDir + name) +
    tail
  );
}

/** A file path typed into the attach dialog, if it names a file. */
export function normalizeFilePath(text: string): string | null {
  const path = expandHome(text.trim());
  try {
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}
