import { useState } from "react";

import { useController } from "../hooks/use-marmot.js";
import { FormModal } from "./FormModal.js";
import { theme } from "./primitives.js";

type RankingFields = { address: string };

/**
 * Chooses the Open Ranking service the app finds people with. The address is
 * saved with the profile and used at once; an empty address turns ranked
 * search off, leaving this chat's members and typed keys.
 */
export function RankingModal(props: {
  onSave: () => void;
  onCancel: () => void;
}) {
  const controller = useController();
  const [error, setError] = useState<string>();

  return (
    <FormModal<RankingFields>
      title="Find people"
      width={70}
      header={
        <box flexDirection="column" marginBottom={1}>
          <text fg={theme.text}>
            Names you search for are sent to this Open Ranking service, which
            ranks the people it finds.
          </text>
          <text fg={theme.muted}>
            Leave it empty to turn ranked search off. Members of this chat and
            typed keys still work.
          </text>
        </box>
      }
      fields={[
        {
          key: "address",
          label: "Open Ranking service address",
          placeholder: "https://ranking.example.com",
        },
      ]}
      initialValues={{ address: controller.profileSearch.providerUrl }}
      saveLabel="Save"
      error={error}
      onSubmit={({ address }) => {
        try {
          controller.profileSearch.configure(address);
        } catch (err) {
          return setError((err as Error).message);
        }
        controller.log(
          controller.profileSearch.providerUrl
            ? `Finding people at ${controller.profileSearch.providerUrl}`
            : "Ranked search is off",
        );
        props.onSave();
      }}
      onCancel={props.onCancel}
    />
  );
}
