import { OpenSeaAPI, OpenSeaAuth, type AuthSigner } from "@opensea/sdk";
import type { Address, Hex } from "viem";
import { privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { z } from "zod";
import type {
  OpenSeaDropStage,
  OpenSeaFetcherOptions,
} from "./opensea-fetcher.js";

export interface WalletInput {
  /** Stable identifier used to associate eligibility results with this wallet. */
  walletId: string;
  /** Raw key is accepted only at the input boundary and must never be logged. */
  privateKey: string;
}

export interface WalletReference {
  /** Stable identifier retained after the private key is no longer needed. */
  walletId: string;
  /** Public address derived locally from the wallet's private key. */
  address: Address;
}

/** 
 * Validate the expected 32-byte hexadecimal format before passing a key to viem.
 * Private keys enter only at the CLI/runtime boundary and are never returned or logged. */
const privateKeySchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "Expected a 32-byte private key")
  // Give the validated string viem's Hex type after runtime shape validation.
  .transform((value) => value as Hex);

/**
 * Ensures wallet IDs are present and unique before creating references/results.
 */
function validateWalletInputs(wallets: readonly WalletInput[]): void {
  // Normalize only for validation; preserve the caller's original IDs in results.
  const walletIds = wallets.map(({ walletId }) => walletId.trim());
  // Empty IDs cannot be used to identify a wallet execution result.
  if (walletIds.some((walletId) => walletId.length === 0)) {
    throw new Error("Every wallet must have a non-empty wallet ID");
  }
  // Duplicate IDs would make later result lookups ambiguous.
  if (new Set(walletIds).size !== walletIds.length) {
    throw new Error("Wallet IDs must be unique");
  }
}

/**
 * Derives public wallet addresses locally while keeping private keys out of
 * returned objects and error messages.
 */
export function getWalletAddresses(
  wallets: readonly WalletInput[],
): WalletReference[] {
  validateWalletInputs(wallets);
  // Keep the input order so each derived reference maps to its source wallet.
  return wallets.map(({ walletId, privateKey }, index) => {
    const parsedKey = privateKeySchema.safeParse(privateKey);
    // Report only the wallet's position; never include the secret key in errors.
    if (!parsedKey.success) {
      throw new Error(
        `Invalid private key for wallet at position ${index + 1}`,
      );
    }

    // Convert a valid private key into its public address without exposing it.
    try {
      return {
        walletId,
        address: privateKeyToAddress(parsedKey.data),
      };
      // The error identifies which input failed without leaking the key itself.
    } catch {
      throw new Error(
        `Could not derive address for wallet at position ${index + 1}`,
      );
    }
  });
}

interface EligibilityBase {
  walletId: string;
  address: Address;
  stageId: string;
  stageName: string;
  allowedQuantity?: number;
}

export type EligibilityResult =
  | (EligibilityBase & { status: "ELIGIBLE" })
  | (EligibilityBase & { status: "INELIGIBLE" })
  | (EligibilityBase & { status: "UNKNOWN"; errorMessage: string });

// Validate the subset of OpenSea's response that this engine consumes.
const eligibilityResponseSchema = z.object({
  stages: z.array(
    z.object({
      stageUuid: z.string().min(1),
      isEligible: z.boolean(),
      mintsRemaining: z.string().nullable().optional(),
      price:z.string().nullable().optional()
    }),
  ),
});

function normalizeStageUuid(uuid: string): string {
  return uuid.replaceAll("-", "").toLowerCase();
}

/**
 * Wraps the configured fetch transport with a timeout while preserving any
 * abort signal already supplied by the caller.
 */
function createTimedFetch(options: OpenSeaFetcherOptions): typeof fetch {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  // Return a compatible fetch function so the same timeout applies to SDK calls.
  return (input, init = {}) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    // Combine caller cancellation with the timeout instead of replacing either.
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    return fetchImpl(input, { ...init, signal });
  };
}

/** Converts unknown thrown values into a safe, displayable error message. */
function getErrorMessage(error: unknown): string {
  // Preserve ordinary Error details; otherwise use a generic diagnostic.
  return error instanceof Error
    ? error.message
    : "OpenSea eligibility request failed for an unknown reason";
}

/** Converts OpenSea's decimal-string quantity to a safe non-negative integer. */
function getAllowedQuantity(
  value: string | null | undefined,
): number | undefined {
  // Null means OpenSea cannot provide a remaining quantity for this result.
  if (value === undefined || value === null) return undefined;
  const quantity = Number(value);
  // Reject unsafe, fractional, or negative quantities rather than misreporting.
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    throw new Error("OpenSea returned an invalid remaining mint quantity");
  }
  return quantity;
}

/** Creates UNKNOWN results for every provided stage when a wallet check fails. */
function getUnknownResults(
  wallet: WalletReference,
  stages: readonly OpenSeaDropStage[],
  errorMessage: string,
): EligibilityResult[] {
  // Preserve stage order so terminal presentation can display the first stage first.
  return stages.map((stage, index) => ({
    walletId: wallet.walletId,
    address: wallet.address,
    stageId: stage.uuid ?? `missing-stage-id-${index + 1}`,
    stageName: stage.label ?? stage.type ?? `Stage ${index + 1}`,
    status: "UNKNOWN",
    errorMessage,
  }));
}

async function checkWalletStages(
  collectionSlug: string,
  walletInput: WalletInput,
  wallet: WalletReference,
  stages: readonly OpenSeaDropStage[],
  options: OpenSeaFetcherOptions,
  fetchImpl: typeof fetch,
): Promise<EligibilityResult[]> {
  // Keep auth and parsed response state local to this wallet's check.
  let auth: OpenSeaAuth | undefined;
  let accessToken: string | undefined;
  let eligibility: z.infer<typeof eligibilityResponseSchema> | undefined;
  let errorMessage: string | undefined;
  let cleanupErrorMessage: string | undefined;

  // Authenticate this wallet and retrieve its own eligibility, since OpenSea
  // scopes the endpoint response to the wallet represented by the JWT.
  try {
    const parsedKey = privateKeySchema.parse(walletInput.privateKey);
    const account = privateKeyToAccount(parsedKey);
    // Adapt viem's local account methods to the signer interface expected by OpenSea.
    const signer: AuthSigner = {
      // OpenSea uses this address to bind the SIWE session to this wallet.
      getAddress: async () => account.address,
      // Sign only the SIWE challenge locally; the private key is never transmitted.
      signMessage: async (message) => account.signMessage({ message }),
    };
    auth = new OpenSeaAuth({ fetch: fetchImpl });
    // Request only the permission required to read drop-stage eligibility.
    const token = await auth.authenticate(signer, {
      scopes: ["read:eligibility"],
    });
    accessToken = token.accessToken;
    // Refresh when necessary, then pass the wallet JWT and app API key to OpenSea.
    const currentToken = await auth.getValidToken();
    accessToken = currentToken.accessToken;
    const api = new OpenSeaAPI({
      apiKey: options.apiKey,
      authToken: accessToken,
      fetch: fetchImpl,
    });
    const response = await api.walletAuth.getDropEligibility(collectionSlug);
    eligibility = eligibilityResponseSchema.parse(response);
    // Retain request/auth failures so this wallet's stages can be marked UNKNOWN.
  } catch (error) {
    errorMessage = getErrorMessage(error);
    // Revoke the scoped token after the check; cleanup failures are surfaced too.
  } finally {
    // Revoke only after authentication created a managed token on this instance.
    if (auth && accessToken) {
      // Token revocation is attempted even after an eligibility request fails.
      try {
        await auth.revoke(accessToken);
        // Cleanup errors change results to UNKNOWN instead of being silently ignored.
      } catch (error) {
        cleanupErrorMessage = `Eligibility token cleanup failed: ${getErrorMessage(error)}`;
      }
    }
  }

  // A cleanup error means auth state could not be fully closed, so report uncertainty.
  if (cleanupErrorMessage) {
    const message = errorMessage
      ? `${errorMessage}; ${cleanupErrorMessage}`
      : cleanupErrorMessage;
    return getUnknownResults(wallet, stages, message);
  }

  // Do not interpret failed or empty API responses as ineligibility.
  if (!eligibility) {
    return getUnknownResults(
      wallet,
      stages,
      errorMessage ?? "OpenSea returned no eligibility data",
    );
  }

  // Join API results to the originally fetched stage list by stable stage UUID.
  const apiStages = new Map(
    eligibility.stages.map((stage) => [
      normalizeStageUuid(stage.stageUuid),
      stage,
    ]),
  );
  // Preserve caller stage ordering and report missing stage data as UNKNOWN.
  return stages.map((stage, index): EligibilityResult => {
    const stageId = stage.uuid ?? `missing-stage-id-${index + 1}`;
    const stageName = stage.label ?? stage.type ?? `Stage ${index + 1}`;
    // A stage without an identifier cannot be safely matched to the API result.
    if (!stage.uuid) {
      return {
        walletId: wallet.walletId,
        address: wallet.address,
        stageId,
        stageName,
        status: "UNKNOWN",
        errorMessage: "Drop metadata did not include a stable stage UUID",
      };
    }

    const result = apiStages.get(normalizeStageUuid(stage.uuid));
    // Missing response entries are unknown, not negative eligibility.
    if (!result) {
      const returnedStageUuids = [...apiStages.keys()];
      return {
        walletId: wallet.walletId,
        address: wallet.address,
        stageId,
        stageName,
        status: "UNKNOWN",
        errorMessage:
          returnedStageUuids.length > 0
            ? `OpenSea did not return eligibility for stage ${stage.uuid}. Returned stage UUIDs: ${returnedStageUuids.join(", ")}`
            : "OpenSea returned no stage eligibility entries.",
      };
    }

    // Convert optional remaining quantity and map the API's boolean status.
    try {
      const allowedQuantity = getAllowedQuantity(result.mintsRemaining);
      return {
        walletId: wallet.walletId,
        address: wallet.address,
        stageId,
        stageName,
        ...(allowedQuantity !== undefined ? { allowedQuantity } : {}),
        status: result.isEligible ? "ELIGIBLE" : "INELIGIBLE",
      };
      // Malformed quantity data makes this stage result uncertain.
    } catch (error) {
      return {
        walletId: wallet.walletId,
        address: wallet.address,
        stageId,
        stageName,
        status: "UNKNOWN",
        errorMessage: getErrorMessage(error),
      };
    }
  });
}

/**
 * Checks every supplied wallet against every drop stage using wallet-specific
 * OpenSea authentication. Results are ordered by stage, then wallet.
 */
export async function getWalletEligibility(
  collectionSlug: string,
  wallets: readonly WalletInput[],
  stages: readonly OpenSeaDropStage[],
  options: OpenSeaFetcherOptions,
): Promise<EligibilityResult[]> {
  const normalizedSlug = collectionSlug.trim();
  // Validate and reject invalid top-level inputs before making any network requests.
  if (!normalizedSlug) {
    throw new Error("Collection slug is required for eligibility checks");
  }
  // Eligibility requires both application access and a wallet-specific JWT.
  if (!options.apiKey.trim()) {
    throw new Error("OpenSea API key is required for eligibility checks");
  }
  // An empty stage list cannot produce meaningful per-stage results.
  if (stages.length === 0) {
    throw new Error(
      "At least one drop stage is required for eligibility checks",
    );
  }

  // Derive each public address locally and reuse the normalized reference.
  const walletReferences = getWalletAddresses(wallets);
  const fetchImpl = createTimedFetch(options);
  const resultsByWallet = new Map<string, EligibilityResult[]>();
  const walletReferencesById = new Map(
    walletReferences.map((wallet) => [wallet.walletId, wallet]),
  );

  // Process wallets sequentially to avoid a burst of SIWE/API requests.
  for (const walletInput of wallets) {
    const walletReference = walletReferencesById.get(walletInput.walletId);
    if (!walletReference) {
      throw new Error(
        `Could not find derived address for wallet ${walletInput.walletId}`,
      );
    }

    const results = await checkWalletStages(
      normalizedSlug,
      walletInput,
      walletReference,
      stages,
      options,
      fetchImpl,
    );
    // Store each wallet's ordered stage results for the final stage-first response.
    resultsByWallet.set(walletReference.walletId, results);
  }

  // Produce stage-major output: all wallet results for stage one, then stage two, etc.
  return stages.flatMap((stage, index) =>
    // Keep wallet input ordering stable within each stage.
    wallets.flatMap((wallet) => {
      const walletResults = resultsByWallet.get(wallet.walletId);
      const result = walletResults?.[index];
      // Omit only an impossible missing result; normal API failures are explicit UNKNOWN rows.
      return result ? [result] : [];
    }),
  );
}
