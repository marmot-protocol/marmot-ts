import { useRef, useState, type ReactNode } from "react";

import { useKeyboard } from "@opentui/react";

import { ModalOverlay, theme } from "./primitives.js";

/** A form's values: text fields hold a string, list fields a string array. */
export type FormValues = Record<string, string | string[]>;

/** How a list field turns typed text into entries and shows them. */
export type ListOptions = {
  /** Turns one typed entry into its stored form, or null if it isn't valid. */
  normalize: (text: string) => string | null;
  /** Shown under the add input when something typed isn't valid. */
  invalidHint: string;
  /** Shown in place of the rows when the list is empty. */
  emptyHint: string;
  /** If set, saving is refused with this message while the list is empty. */
  required?: string;
  /** How an entry is shown in its row (defaults to the entry itself). */
  display?: (entry: string) => string;
  /** Splits typed or pasted text into entries (default: spaces and commas). */
  split?: (text: string) => string[];
};

export type FormField<T extends FormValues> = {
  key: keyof T & string;
  label: string;
  placeholder?: string;
  /** Makes this a list field (its value must be a `string[]`). */
  list?: ListOptions;
};

/** One place keyboard focus can rest. */
type Stop =
  | { kind: "text"; field: number }
  | { kind: "row"; field: number; row: number }
  | { kind: "add"; field: number }
  | { kind: "save" };

const isEnter = (name: string) => name === "return" || name === "enter";

/**
 * A modal form of stacked fields and a save button.
 *
 * Text fields are single-line inputs. List fields show one row per entry, each
 * with a remove button (✕, or Delete/Backspace when the row is highlighted),
 * followed by an input that adds what's typed when you press Enter. Pasting
 * several entries separated by spaces or commas adds them all.
 *
 * Tab/↑/↓ move between inputs, rows and the save button. Enter saves from a
 * text field, an empty add input or the save button; Ctrl+S saves from
 * anywhere; Esc cancels. Anything still typed in an add input is added on save.
 *
 * Backs ProfileModal, MailboxesModal, GroupInfoModal and the chat relay prompt.
 */
export function FormModal<T extends FormValues>(props: {
  title: string;
  width: number;
  fields: readonly FormField<T>[];
  initialValues: T;
  saveLabel: string;
  /** Footer for text fields and the save button (lists use their own). */
  footer?: string;
  /** Optional intro/explanation rendered above the fields. */
  header?: ReactNode;
  /** Why saving was refused, shown under the fields so the form stays open. */
  error?: string;
  onSubmit: (values: T) => void;
  onCancel: () => void;
}) {
  const { fields } = props;
  const initial = useRef<T>(props.initialValues);
  const [values, setValues] = useState<T>(initial.current);
  // Text typed in each list field's add input. The input is uncontrolled: to
  // replace its text we remount it (bumping `key`) seeded with `text`.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [seeds, setSeeds] = useState<
    Record<string, { key: number; text: string }>
  >({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  // Start in the first input, never on a row (where a stray key removes it).
  const [index, setIndex] = useState(() => {
    let i = 0;
    for (const field of props.fields) {
      if (!field.list) return i;
      i += ((props.initialValues[field.key] as string[]) ?? []).length;
      return i; // the field's add input
    }
    return i;
  });

  const listOf = (key: string) => (values[key] as string[] | undefined) ?? [];

  const stops: Stop[] = [];
  fields.forEach((field, f) => {
    if (!field.list) return void stops.push({ kind: "text", field: f });
    listOf(field.key).forEach((_, row) =>
      stops.push({ kind: "row", field: f, row }),
    );
    stops.push({ kind: "add", field: f });
  });
  stops.push({ kind: "save" });
  const current = Math.min(index, stops.length - 1);
  const stop = stops[current];
  const stopIndex = (match: (s: Stop) => boolean) => stops.findIndex(match);

  const move = (delta: number) =>
    setIndex(
      (i) =>
        (Math.min(i, stops.length - 1) + delta + stops.length) % stops.length,
    );

  const replaceDraft = (key: string, text: string) => {
    setDrafts((prev) => ({ ...prev, [key]: text }));
    setSeeds((prev) => ({
      ...prev,
      [key]: { key: (prev[key]?.key ?? 0) + 1, text },
    }));
  };

  /**
   * Adds what's typed in a list field's input. Returns the updated list, or
   * null if something typed isn't valid (it stays in the input, with a hint).
   */
  const addDraft = (field: FormField<T>): string[] | null => {
    const options = field.list!;
    const draft = drafts[field.key] ?? "";
    const typed = (options.split?.(draft) ?? draft.split(/[\s,]+/)).filter(
      Boolean,
    );
    const list = listOf(field.key);
    if (typed.length === 0) return list;
    const next = [...list];
    const invalid: string[] = [];
    for (const text of typed) {
      const entry = options.normalize(text);
      if (entry === null) invalid.push(text);
      else if (!next.includes(entry)) next.push(entry);
    }
    setValues((prev) => ({ ...prev, [field.key]: next }));
    replaceDraft(field.key, invalid.join(" "));
    setErrors((prev) => ({
      ...prev,
      [field.key]: invalid.length
        ? `${options.invalidHint}: ${invalid.join(", ")}`
        : undefined,
    }));
    // Keep focus on the add input, which moved down past the new rows.
    const added = next.length - list.length;
    if (added) setIndex((i) => i + added);
    return invalid.length ? null : next;
  };

  const removeRow = (f: number, row: number) => {
    const key = fields[f].key;
    setValues((prev) => ({
      ...prev,
      [key]: (prev[key] as string[]).filter((_, i) => i !== row),
    }));
    setErrors((prev) => ({ ...prev, [key]: undefined }));
  };

  const save = () => {
    const next = { ...values } as Record<string, string | string[]>;
    const nextErrors: Record<string, string | undefined> = {};
    let ok = true;
    for (const field of fields) {
      if (!field.list) continue;
      const list = addDraft(field);
      if (list === null) {
        ok = false;
        continue;
      }
      next[field.key] = list;
      if (field.list.required && list.length === 0) {
        nextErrors[field.key] = field.list.required;
        ok = false;
      }
    }
    if (!ok) {
      setErrors((prev) => ({ ...prev, ...nextErrors }));
      return;
    }
    props.onSubmit(next as T);
  };

  useKeyboard((key) => {
    if (key.name === "escape") return props.onCancel();
    if (key.ctrl && key.name === "s") return save();
    if (key.name === "tab") return move(key.shift ? -1 : 1);
    if (key.name === "down") return move(1);
    if (key.name === "up") return move(-1);
    if (stop.kind === "row") {
      if (["delete", "backspace", "x", "d"].includes(key.name))
        removeRow(stop.field, stop.row);
      return;
    }
    // Inputs handle their own Enter (see onSubmit below).
    if (stop.kind === "save" && isEnter(key.name)) save();
  });

  const footer =
    stop.kind === "row"
      ? "del remove · ↑↓ move · ctrl+s save · esc cancel"
      : stop.kind === "add"
        ? "enter add · ↑↓ move · ctrl+s save · esc cancel"
        : (props.footer ?? "tab move · enter save · esc cancel");

  return (
    <ModalOverlay title={props.title} width={props.width} footer={footer}>
      {props.header}
      {fields.map((field, f) => {
        const active = stop.kind !== "save" && stop.field === f;
        return (
          <box
            key={field.key}
            flexDirection="column"
            marginTop={f === 0 ? 0 : 1}
          >
            <text fg={active ? theme.accent : theme.labelActive}>
              {field.label}
            </text>
            {field.list ? (
              <ListField
                field={field}
                entries={listOf(field.key)}
                stop={stop}
                index={f}
                seed={seeds[field.key] ?? { key: 0, text: "" }}
                error={errors[field.key]}
                onFocusRow={(row) =>
                  setIndex(
                    stopIndex(
                      (s) => s.kind === "row" && s.field === f && s.row === row,
                    ),
                  )
                }
                onFocusAdd={() =>
                  setIndex(stopIndex((s) => s.kind === "add" && s.field === f))
                }
                onRemove={(row) => removeRow(f, row)}
                onDraft={(text) =>
                  setDrafts((prev) => ({ ...prev, [field.key]: text }))
                }
                onSubmitDraft={() => {
                  // Enter on an empty add input saves the whole form.
                  if ((drafts[field.key] ?? "").trim()) addDraft(field);
                  else save();
                }}
              />
            ) : (
              <box
                border
                borderStyle="rounded"
                borderColor={active ? theme.accent : theme.border}
                paddingX={1}
                height={3}
                onMouseDown={() =>
                  setIndex(stopIndex((s) => s.kind === "text" && s.field === f))
                }
              >
                <input
                  value={initial.current[field.key] as string}
                  focused={active}
                  placeholder={field.placeholder}
                  onInput={(value: string) =>
                    setValues((prev) => ({ ...prev, [field.key]: value }))
                  }
                  onSubmit={(() => save()) as any}
                />
              </box>
            )}
          </box>
        );
      })}

      {props.error ? <text fg={theme.error}>{props.error}</text> : null}

      <box marginTop={1} flexDirection="row">
        <box
          border
          height={3}
          paddingX={1}
          borderColor={stop.kind === "save" ? theme.accent : theme.borderDim}
          backgroundColor={stop.kind === "save" ? theme.selectionBg : undefined}
          onMouseDown={() => save()}
        >
          <text fg={stop.kind === "save" ? theme.accent : theme.text}>
            {props.saveLabel}
          </text>
        </box>
      </box>
    </ModalOverlay>
  );
}

/** A list field: a row per entry with a remove button, then an add input. */
function ListField<T extends FormValues>(props: {
  field: FormField<T>;
  entries: string[];
  stop: Stop;
  index: number;
  seed: { key: number; text: string };
  error?: string;
  onFocusRow: (row: number) => void;
  onFocusAdd: () => void;
  onRemove: (row: number) => void;
  onDraft: (text: string) => void;
  onSubmitDraft: () => void;
}) {
  const { field, stop, index } = props;
  const options = field.list!;
  const addFocused = stop.kind === "add" && stop.field === index;

  return (
    <box flexDirection="column">
      {props.entries.length === 0 ? (
        <text fg={theme.dim} paddingLeft={1}>
          {options.emptyHint}
        </text>
      ) : (
        props.entries.map((entry, row) => {
          const focused =
            stop.kind === "row" && stop.field === index && stop.row === row;
          return (
            <box
              key={entry}
              flexDirection="row"
              paddingX={1}
              backgroundColor={focused ? theme.selectionBg : undefined}
              onMouseDown={() => props.onFocusRow(row)}
            >
              <text flexGrow={1} fg={focused ? theme.text : theme.muted}>
                {`${focused ? "›" : "·"} ${options.display?.(entry) ?? entry}`}
              </text>
              <text
                fg={focused ? theme.error : theme.dim}
                onMouseDown={(event: { stopPropagation?: () => void }) => {
                  event.stopPropagation?.();
                  props.onRemove(row);
                }}
              >
                {focused ? "✕ remove" : "✕"}
              </text>
            </box>
          );
        })
      )}
      <box
        border
        borderStyle="rounded"
        borderColor={addFocused ? theme.accent : theme.border}
        paddingX={1}
        height={3}
        onMouseDown={props.onFocusAdd}
      >
        <input
          key={props.seed.key}
          value={props.seed.text}
          focused={addFocused}
          placeholder={field.placeholder}
          onInput={props.onDraft}
          onSubmit={props.onSubmitDraft as any}
        />
      </box>
      {props.error ? <text fg={theme.error}>{props.error}</text> : null}
    </box>
  );
}
