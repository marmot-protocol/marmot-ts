import type { ProfileContent } from "applesauce-core/helpers/profile";

import { FormModal, type FormField } from "./FormModal.js";

const FIELDS: readonly FormField<ProfileFields>[] = [
  { key: "name", label: "Name", placeholder: "what people should call you" },
  { key: "about", label: "About", placeholder: "a short bio" },
  { key: "picture", label: "Picture URL", placeholder: "https://…" },
  {
    key: "nip05",
    label: "Verified address (NIP-05)",
    placeholder: "you@example.com",
  },
];

type ProfileFields = {
  name: string;
  about: string;
  picture: string;
  nip05: string;
};

/**
 * A modal form for editing the user's kind 0 profile (NIP-01 metadata).
 * Tab/↑/↓ move between fields, Enter saves & publishes, Esc cancels.
 */
export function ProfileModal(props: {
  profile: ProfileContent | null;
  onSave: (fields: ProfileContent) => void;
  onCancel: () => void;
}) {
  return (
    <FormModal<ProfileFields>
      title="Your profile"
      width={64}
      fields={FIELDS}
      initialValues={{
        name: props.profile?.name ?? "",
        about: props.profile?.about ?? "",
        picture: props.profile?.picture ?? "",
        nip05: props.profile?.nip05 ?? "",
      }}
      saveLabel="Save"
      footer="tab move · enter save · esc cancel"
      onSubmit={(fields) => props.onSave({ ...fields })}
      onCancel={props.onCancel}
    />
  );
}
