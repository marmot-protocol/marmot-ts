import { FormModal, type FormField } from "./FormModal.js";
import { relayListOptions } from "./list-fields.js";
import { theme } from "./primitives.js";

type MailboxFields = { mailboxes: string[]; invites: string[] };

const FIELDS: readonly FormField<MailboxFields>[] = [
  {
    key: "mailboxes",
    label: "Mailboxes — relays you publish to and receive events on",
    placeholder: "add a relay, e.g. relay.damus.io",
    list: relayListOptions({
      required: "Add at least one mailbox relay",
    }),
  },
  {
    key: "invites",
    label: "Invite inbox — where invitations to chats are delivered",
    placeholder: "add a relay, e.g. relay.damus.io",
    list: relayListOptions({
      required: "Add at least one relay for invites",
    }),
  },
];

/**
 * Edits the account's mailboxes: its NIP-65 relay list (kind 10002), where it
 * publishes and where others find its events and KeyPackages, and its invite
 * inbox (kind 10050), where gift-wrapped welcomes are delivered.
 */
export function MailboxesModal(props: {
  /** True when opened because the account has no relay lists yet. */
  setup?: boolean;
  mailboxes: string[];
  invites: string[];
  onSave: (mailboxes: string[], invites: string[]) => void;
  onCancel: () => void;
}) {
  return (
    <FormModal<MailboxFields>
      title={props.setup ? "Set up your mailboxes" : "Mailboxes"}
      width={74}
      fields={FIELDS}
      initialValues={{ mailboxes: props.mailboxes, invites: props.invites }}
      header={
        props.setup ? (
          <text fg={theme.text} marginBottom={1}>
            Before you can chat, pick a few relays. Other people use these to
            find you and send you invites.
          </text>
        ) : undefined
      }
      saveLabel="Save"
      onSubmit={(values) => props.onSave(values.mailboxes, values.invites)}
      onCancel={props.onCancel}
    />
  );
}
