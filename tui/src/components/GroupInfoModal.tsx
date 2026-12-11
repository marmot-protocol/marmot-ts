import type { MarmotGroup } from "@internet-privacy/marmot-ts/client";

import { FormModal, type FormField } from "./FormModal.js";
import { relayListOptions, serverListOptions } from "./list-fields.js";

type GroupInfoFields = {
  name: string;
  description: string;
  relays: string[];
  blossom: string[];
};

const FIELDS: readonly FormField<GroupInfoFields>[] = [
  { key: "name", label: "Name", placeholder: "chat name" },
  {
    key: "description",
    label: "Description",
    placeholder: "what this chat is for",
  },
  {
    key: "relays",
    label: "Relays — where this chat's messages are sent",
    placeholder: "add a relay, e.g. relay.damus.io",
    list: relayListOptions({ required: "A chat needs at least one relay" }),
  },
  {
    key: "blossom",
    label: "File servers (Blossom) — where encrypted files are stored",
    placeholder: "add a server, e.g. blossom.example.com",
    list: serverListOptions({
      emptyHint: "No file servers listed",
    }),
  },
];

/** Chat settings for admins: name, description, relays and file servers. */
export function GroupInfoModal(props: {
  group: MarmotGroup;
  onSave: (fields: {
    name: string;
    description: string;
    blossomServers: string[];
    relays: string[];
  }) => void;
  onCancel: () => void;
}) {
  const endpoints = props.group.groupData?.encryptedMedia?.defaultBlobEndpoints;
  return (
    <FormModal<GroupInfoFields>
      title="Chat settings"
      width={78}
      fields={FIELDS}
      initialValues={{
        name: props.group.groupData?.name ?? "",
        description: props.group.groupData?.description ?? "",
        relays: props.group.relays ?? [],
        blossom: endpoints?.map((e) => e.baseUrl) ?? [],
      }}
      saveLabel="Save"
      onSubmit={(fields) =>
        props.onSave({
          name: fields.name,
          description: fields.description,
          blossomServers: fields.blossom,
          relays: fields.relays,
        })
      }
      onCancel={props.onCancel}
    />
  );
}
