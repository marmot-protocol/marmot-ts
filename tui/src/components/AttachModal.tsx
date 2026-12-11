import { normalizeFilePath, splitWords } from "../helpers/attach.js";
import { FormModal, type FormField } from "./FormModal.js";
import { serverListOptions } from "./list-fields.js";
import { theme } from "./primitives.js";

export type AttachFields = {
  files: string[];
  caption: string;
  type: string;
  /** Only asked for when the chat has no file servers yet. */
  servers: string[];
};

const FILES: FormField<AttachFields> = {
  key: "files",
  label: "Files",
  placeholder: "type or paste a path, e.g. ~/Pictures/photo.png",
  list: {
    normalize: normalizeFilePath,
    split: splitWords,
    invalidHint: "No such file",
    emptyHint: "No files yet — add one below",
    required: "Add at least one file",
    display: (path) =>
      process.env.HOME && path.startsWith(`${process.env.HOME}/`)
        ? `~${path.slice(process.env.HOME.length)}`
        : path,
  },
};

const FIELDS: readonly FormField<AttachFields>[] = [
  FILES,
  { key: "caption", label: "Caption (optional)", placeholder: "say something" },
  {
    key: "type",
    label: "Type (optional) — for every file; guessed from the name if empty",
    placeholder: "e.g. image/png",
  },
];

const SERVERS: FormField<AttachFields> = {
  key: "servers",
  label: "File servers (Blossom) — where this chat's encrypted files go",
  placeholder: "add a server, e.g. blossom.example.com",
  list: serverListOptions({ required: "Add at least one file server" }),
};

/**
 * Picks files to send, with a caption. When the chat has no file servers yet,
 * an admin also chooses them here (`needsServers`), and
 * they're set for the whole chat before the files go out.
 */
export function AttachModal(props: {
  initialFiles: string[];
  initialCaption: string;
  /** Set when the chat has no file servers: the admin must pick some. */
  needsServers?: boolean;
  onSend: (values: AttachFields) => void;
  onCancel: () => void;
}) {
  const needsServers = props.needsServers === true;
  return (
    <FormModal<AttachFields>
      title="Send files"
      width={78}
      header={
        needsServers ? (
          <text fg={theme.warn} marginBottom={1}>
            This chat has nowhere to store files yet. Choose its file servers
            below; they're saved for everyone in the chat.
          </text>
        ) : undefined
      }
      fields={needsServers ? [...FIELDS, SERVERS] : FIELDS}
      initialValues={{
        files: props.initialFiles,
        caption: props.initialCaption,
        type: "",
        servers: [],
      }}
      saveLabel="Send"
      footer="tab move · enter send · esc cancel"
      onSubmit={props.onSend}
      onCancel={props.onCancel}
    />
  );
}
