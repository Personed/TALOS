import { afterEach, expect, test } from "bun:test";
import { WalletRelayIdentityError } from "@talos/adapters";
import { testConfig } from "@talos/config";
import { createTestDatabase } from "@talos/db/testing";
import { createLocalKeyWrapper, walletRelayCredentials } from "@talos/engine";
import type { TALOSModule } from "@talos/modules";
import { createLogger } from "../src/logger";
import { installationKeyWrappers } from "../src/start";

// `main.ts wallet-relay-attach` seals the identity TALOS's operator gave with the key wrappers the server builds at
// start (docs/adr/doug-0135-doug-wallet.md §5): a module's own included, or the server couldn't open it.

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

const RELAY = "https://relay.example/api/wallet-relay/v1";

/** A module that wraps keys its own way: a key of its own under an id of its own, the older local one kept. */
function keyModule(): { module: TALOSModule; id: string } {
  const inner = createLocalKeyWrapper("a-module-kms-stand-in-".padEnd(48, "k"));
  const id = "module-kms:v1";
  return {
    id,
    module: {
      name: "test-kms",
      adapters: ({ defaults }) => ({
        keyWrapper: { id, wrap: inner.wrap, unwrap: inner.unwrap },
        legacyKeyWrappers: [defaults.keyWrapper],
      }),
    },
  };
}

test("an identity attached by the command opens with the server's key wrappers, a module's included", async () => {
  const database = await createTestDatabase();
  closers.push(database.close);
  const config = testConfig({ WALLET_RELAY_URL: RELAY });
  const log = createLogger("error");
  const { module, id } = keyModule();
  const identity = { instanceId: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b", secret: "from-the-operator" };

  const sealing = await installationKeyWrappers({
    config,
    db: database.db,
    edition: "selfhost",
    modules: [module],
    log,
  });
  expect(sealing[0]?.id).toBe(id);
  await walletRelayCredentials(database.db, () => sealing, RELAY).attach(identity);

  // The server at start: the module's wrapper first, `AGENTES_SECRET`'s among the older ones (`keyWrappers` in
  // `start.ts`), built again as it builds them.
  const server = await installationKeyWrappers({
    config,
    db: database.db,
    edition: "selfhost",
    modules: [module],
    log,
  });
  expect(await walletRelayCredentials(database.db, () => server, RELAY).get()).toEqual(identity);
  // Its module's wrapper alone opens it: never sealed with `AGENTES_SECRET` behind the module's back.
  const moduleOnly = server.filter((w) => w.id === id);
  expect(await walletRelayCredentials(database.db, () => moduleOnly, RELAY).get()).toEqual(identity);
  // What the command did before: `AGENTES_SECRET` alone, which that server reads as a key it doesn't have.
  const local = createLocalKeyWrapper(config.AGENTES_SECRET);
  await walletRelayCredentials(database.db, () => [local], RELAY).attach(identity);
  await expect(walletRelayCredentials(database.db, () => moduleOnly, RELAY).get()).rejects.toBeInstanceOf(
    WalletRelayIdentityError,
  );
});

test("with no module, the wrappers are AGENTES_SECRET's alone, as the boot's", async () => {
  const database = await createTestDatabase();
  closers.push(database.close);
  const config = testConfig({ WALLET_RELAY_URL: RELAY });
  const wrappers = await installationKeyWrappers({
    config,
    db: database.db,
    edition: "selfhost",
    log: createLogger("error"),
  });
  expect(wrappers.map((w) => w.id)).toEqual([createLocalKeyWrapper(config.AGENTES_SECRET).id]);
});
