import { EventStore } from "applesauce-core/event-store";
import type { PrivateKeyAccount } from "applesauce-accounts/accounts";

import { fakeBackend } from "../../marmot/__tests__/fake-backend.js";
import { MarmotController } from "../../marmot/controller.js";
import {
  kind0,
  mount,
  people,
  storeProfiles,
  type MountedApp,
} from "./test-app.js";

export { kind0 };

/**
 * The real app over the real controller, with the client, pool and directory
 * replaced by fakes. What the app sends reaches `sent` as the rumors it hands
 * to the client, `requests` and `identities` record every lookup that could
 * lead to an invite, and `commits()` counts group changes. The chat has `me`
 * and Alice in it.
 *
 * Unlike `launch`, this loads the library itself, so it needs the library
 * built.
 */
export async function live(
  options: {
    /** Kind 0 profiles, signed by their owners, in the app's event store. */
    profiles?: { who: PrivateKeyAccount; content: object }[];
  } = {},
) {
  const eventStore = new EventStore();
  await storeProfiles(eventStore, options.profiles ?? []);
  const members = await Promise.all(
    [people.me, people.alice].map((who) => who.signer.getPublicKey()),
  );
  const backend = fakeBackend({ pubkey: members[0]!, members, eventStore });
  const controller = new MarmotController({
    client: backend.client,
    pool: backend.pool,
    directory: backend.directory,
    eventStore,
    profileLoader: backend.profileLoader,
    signer: people.me.signer,
    pubkey: members[0]!,
    relays: [],
    clientId: "01".repeat(32),
    debug: false,
  });
  await controller.start();
  return { ...(await mount(controller)), ...backend, controller, eventStore };
}

export type LiveApp = Awaited<ReturnType<typeof live>>;
export type { MountedApp };
