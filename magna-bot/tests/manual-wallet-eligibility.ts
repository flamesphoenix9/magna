import "dotenv/config";

import {
  askHidden,
  askNumber,
  askText,
  closePrompts,
} from "../src/engine/prompt.js";
import { getWalletEligibility, type WalletInput } from "../src/engine/wallets.js";
import type { OpenSeaDropStage } from "../src/engine/opensea-fetcher.js";

async function main(): Promise<void> {
  const apiKey =
    process.env.OPENSEA_API_KEY?.trim() ||
    (await askHidden("OpenSea API key: "));
  if (!apiKey) {
    throw new Error("An OpenSea API key is required.");
  }

  const collectionSlug = await askText("OpenSea collection slug: ");
  if (!collectionSlug) {
    throw new Error("A collection slug is required.");
  }

  const walletCount = await askNumber(
    "Number of wallets to check: ",
    1,
    { minimum: 1, maximum: 100 },
  );
  const wallets: WalletInput[] = [];
  for (let index = 1; index <= walletCount; index += 1) {
    const walletId = await askText(`Wallet ${index} ID: `, `wallet-${index}`);
    const privateKey = await askHidden(`Wallet ${index} private key: `);
    wallets.push({ walletId, privateKey });
  }

  const stageCount = await askNumber(
    "Number of stages to check: ",
    1,
    { minimum: 1, maximum: 100 },
  );
  const stages: OpenSeaDropStage[] = [];
  for (let index = 1; index <= stageCount; index += 1) {
    const uuid = await askText(`Stage ${index} UUID: `);
    if (!uuid) {
      throw new Error(`A UUID is required for stage ${index}.`);
    }
    const label = await askText(`Stage ${index} label (optional): `);
    stages.push({
      uuid,
      ...(label ? { label } : {}),
      raw: {},
    });
  }

  const results = await getWalletEligibility(
    collectionSlug,
    wallets,
    stages,
    { apiKey },
  );

  console.log("\nWallet eligibility results:");
  console.log(JSON.stringify(results, null, 2));
}

main()
  .catch((error: unknown) => {
    const message =
      error instanceof Error ? error.message : "Unexpected eligibility error.";
    console.error(`\nWallet eligibility test failed: ${message}`);
    process.exitCode = 1;
  })
  .finally(closePrompts);
