import {
  isMessageExpired,
  type MarmotGroup,
} from "@internet-privacy/marmot-ts/client";

type Messages = MarmotGroup["database"]["messages"];

export async function replyContext(
  tags: string[][],
  messages: Pick<Messages, "get">,
) {
  const id = tags.find(([name]) => name === "q")?.[1];
  if (!id || !/^[0-9a-f]{64}$/.test(id)) return {};
  const parent = await messages.get(id);
  // A q tag's author hint is supplied by the sender. Only a retained chat in
  // this group establishes who actually wrote the parent.
  if (!parent || parent.kind !== 9 || isMessageExpired(parent))
    return { replyTo: { messageId: id } };
  return {
    replyTo: {
      messageId: id,
      author: parent.pubkey,
      preview: parent.content.slice(0, 256),
    },
  };
}
