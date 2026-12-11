import { describe, expect, it } from "vitest";

import { memoryDatabase } from "../../__tests__/helpers/database.js";
import { MockNetwork } from "../../__tests__/helpers/mock-network.js";
import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import { GroupsManager } from "../groups-manager.js";
import type { MarmotGroup } from "../group/marmot-group.js";
import type {
  AccountTransaction,
  MarmotAccountDatabase,
} from "../storage/database/types.js";

const RELAY = "wss://relay.test";

describe("GroupsManager concurrent adoption", () => {
  it("returns the adopting instance to a load that races its first save", async () => {
    const database = memoryDatabase();
    const manager = new GroupsManager({
      database,
      signer: testAccount(0).signer,
      network: new MockNetwork([RELAY]),
    });

    // Once the group's create intent completes, the group is saved and listed
    // but not cached yet: start a load (as `groups.watch()` does) right then.
    const account = database.account as MarmotAccountDatabase;
    const transaction = account.transaction.bind(account);
    let raced: Promise<MarmotGroup[]> | undefined;
    account.transaction = async <T>(
      fn: (tx: AccountTransaction) => Promise<T>,
    ) => {
      let completing = false;
      const result = await transaction(async (tx) => {
        const remove = tx.intents.delete.bind(tx.intents);
        tx.intents.delete = (id) => {
          if (id.startsWith("create:")) completing = true;
          return remove(id);
        };
        return fn(tx);
      });
      if (completing && !raced) {
        raced = manager.loadAll();
        // Hold the adopter in the window (founding Welcome delivery runs
        // here) long enough for an unguarded load to build its own instance.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return result;
    };

    const created = await manager.create("Raced", { relays: [RELAY] });
    const loaded = await raced!;
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toBe(created);
    expect(manager.loaded).toEqual([created]);
    expect(created.closedSignal.aborted).toBe(false);
  });
});
