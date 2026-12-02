import { getAddress, isAddress, type Address } from "viem";
import { SUPPORTED_CHAINS, type ChainId } from "../types/mint.js";

const API_BASE_URL = "https://api.opensea.io/api/v2";
const REQUEST_TIMEOUT_MS = 10_000;

// Every stage
export interface OpenSeaDropStage {
  uuid?: string;
  label?: string;
  type?: string;
  price?: unknown;
  startTime?: string | number;
  endTime?: string | number;
  maxPerWallet?: number | string | unknown;
  raw: Record<string, unknown>;
}

// Defining the contract interface
export interface OpenSeaDropContract {
  address: Address;
  chain?: string;
  chainId?: ChainId;
  tokenStandard?: string;
}

// Defining the drop details
export interface OpenSeaDropDetails {
  collectionSlug: string;
  collectionName: string;
  description?: string;
  openseaUrl?: string;
  contracts: OpenSeaDropContract[];
  stages: OpenSeaDropStage[];
  raw: Record<string, unknown>;
}

// Defining the optiions for fetching from opensea API
export interface OpenSeaFetcherOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

// Defining the Error by extending Error base class
export class OpenSeaFetcherError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "OpenSeaFetcherError";
  }
}

// defining types for possible inputs types
type ResolvedInput =
  | { kind: "slug"; slug: string }
  | { kind: "contract"; address: Address; chainSlug?: string };

// Returns whether the value is a plain record-like object, suitable for keyed access.
function isRecord(value: unknown): value is Record<string, unknown> {
  // Checks whether a value is a non-null object and not an array.
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 
 * Returns the first non-empty string found under the supplied keys.
*/
function firstString(
  value: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

/**
 * Returns the first value under the supplied keys that can represent a time:
 * any string or a finite number. Returns undefined if no key has a valid value.
*/
function firstTime(
  value: Record<string, unknown>,
  keys: string[],
): string | number | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (
      typeof candidate === "string" ||
      (typeof candidate === "number" && Number.isFinite(candidate))
    ) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Trims and classifies input as a collection slug, contract address, or
 * supported OpenSea URL. Invalid or unsupported values are rejected with a
 * user-facing error; URL path segments are decoded before being inspected.
 */
function normalizeInput(input: string): ResolvedInput {
  const trimmed = input.trim();
  // Reject empty input before trying to parse it.
  if (!trimmed) {
    throw new OpenSeaFetcherError(
      "Enter an OpenSea collection slug, contract address, or link.",
    );
  }

  // A bare Ethereum address directly identifies a contract.
  if (isAddress(trimmed)) {
    return { kind: "contract", address: getAddress(trimmed) };
  }

  // Parse URL-shaped input, allowing only HTTPS links on OpenSea's domain.
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      // Keep malformed URL failures consistent with other input errors.
      throw new OpenSeaFetcherError("The OpenSea link is not a valid URL.");
    }

    // Disallow insecure protocols and unrelated or lookalike domains.
    if (
      url.protocol !== "https:" ||
      (url.hostname !== "opensea.io" && url.hostname !== "www.opensea.io")
    ) {
      throw new OpenSeaFetcherError(
        "Only https://opensea.io links are supported.",
      );
    }

    // Decode non-empty path segments so encoded slugs and addresses can match.
    const parts = url.pathname
      .split("/")
      .filter(Boolean)
      .map((part) => decodeURIComponent(part));

    // A collection URL uses its second path segment as the collection slug.
    if (parts[0] === "collection" && parts[1]) {
      return { kind: "slug", slug: parts[1] };
    }

    // Asset and item URLs include a chain slug and contract address in the path.
    if ((parts[0] === "assets" || parts[0] === "item") && parts.length >= 4) {
      const chainSlug = parts[1]?.toLowerCase();
      const address = parts[2];
      // Validate and checksum the address before returning the contract input.
      if (address && isAddress(address)) {
        return {
          kind: "contract",
          address: getAddress(address),
          ...(chainSlug ? { chainSlug } : {}),
        };
      }
    }

    // Reject links that do not use one of the supported OpenSea path formats.
    throw new OpenSeaFetcherError(
      "Link must be an OpenSea collection link or an NFT asset link containing a contract address.",
    );
  }

  // Bare slugs cannot contain path separators and are limited in length.
  if (trimmed.includes("/") || trimmed.length > 200) {
    throw new OpenSeaFetcherError(
      "Enter a collection slug, contract address, or supported OpenSea link.",
    );
  }

  // Any remaining valid input is interpreted as a collection slug.
  return { kind: "slug", slug: trimmed };
}

// Returns the configured chain ID for an OpenSea chain slug, or undefined if the slug is unsupported.
function getConfiguredChainId(chainSlug: string): ChainId | undefined {
  return SUPPORTED_CHAINS.find((chain) => chain.openSeaSlug === chainSlug)?.id;
}

/**
 * Requests an OpenSea API endpoint and parses its response as JSON.
 * Network, unsuccessful HTTP, and invalid JSON responses are reported as
 * OpenSeaFetcherError. If allowNotFound is true, an HTTP 404 returns null.
 */
export async function requestJson(
  path: string,
  options: Required<Pick<OpenSeaFetcherOptions, "apiKey">> &
    Pick<OpenSeaFetcherOptions, "fetchImpl" | "timeoutMs">,
  allowNotFound = false,
): Promise<unknown | null> {
  // Use a caller-provided fetch implementation when available, otherwise use the global fetch.
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;

  // Send the API key and enforce the configured request timeout.
  try {
    response = await fetchImpl(`${API_BASE_URL}${path}`, {
      headers: {
        accept: "application/json",
        "X-API-KEY": options.apiKey,
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : "unknown network error";
    throw new OpenSeaFetcherError(`OpenSea request failed; reason:  ${reason}`);
  }

  // Allow callers to handle a missing resource without treating it as an error.
  if (allowNotFound && response.status === 404) {
    return null;
  }

  // Map other unsuccessful HTTP responses to an error with useful guidance.
  if (!response.ok) {
    const detail =
      response.status === 401 || response.status === 403
        ? "Check that the OpenSea API key is valid and enabled."
        : response.status === 429
          ? "OpenSea rate limit reached; wait before retrying."
          : `OpenSea returned HTTP ${response.status}.`;
    throw new OpenSeaFetcherError(detail, response.status);
  }

  // Parse the successful response body and report malformed JSON explicitly.
  try {
    return await response.json();
  } catch {
    throw new OpenSeaFetcherError(
      "OpenSea returned an invalid JSON response.",
      response.status,
    );
  }
}

/**
 * Finds the OpenSea collection and chain for a contract address. If a chain is
 * provided, only that chain is checked; otherwise, all configured chains are
 * queried. Throws when the contract is missing, the response is invalid, or
 * the address matches more than one configured chain.
 */
async function findContractCollection(
  address: Address,
  chainSlug: string | undefined,
  options: OpenSeaFetcherOptions,
): Promise<{ slug: string; contract: OpenSeaDropContract }> {
  // Use the explicitly supplied chain, or search every configured chain.
  const candidates = chainSlug
    ? [chainSlug]
    : SUPPORTED_CHAINS.map((chain) => chain.openSeaSlug);

  // Reject unsupported chains before making any OpenSea requests.
  if (chainSlug && !getConfiguredChainId(chainSlug)) {
    throw new OpenSeaFetcherError(
      `The asset is on "${chainSlug}", which is not in the configured supported-chain list.`,
    );
  }

  // Query candidate chains concurrently; a missing contract is not an error
  // here because the address may exist on another candidate chain.
  const matches = await Promise.all(
    candidates.map(async (candidate) => {
      const result = await requestJson(
        `/chain/${encodeURIComponent(candidate)}/contract/${encodeURIComponent(address)}`,
        options,
        true,
      );
      if (result === null) return undefined;
      // Validate the response before extracting its collection metadata.
      if (!isRecord(result)) {
        throw new OpenSeaFetcherError(
          "OpenSea returned an invalid contract response.",
        );
      }

      const slug = firstString(result, ["collection"]);
      if (!slug) {
        throw new OpenSeaFetcherError(
          "OpenSea contract response did not contain a collection slug.",
        );
      }

      // Include chain metadata when known, and the token standard when given.
      const chainId = getConfiguredChainId(candidate);
      const tokenStandard = firstString(result, [
        "contract_standard",
        "contractStandard",
      ]);
      return {
        slug,
        contract: {
          address,
          chain: candidate,
          ...(chainId !== undefined ? { chainId } : {}),
          ...(tokenStandard ? { tokenStandard } : {}),
        },
      };
    }),
  );
  // Discard candidates where OpenSea did not find the contract.
  const found = matches.filter(
    (match): match is NonNullable<typeof match> => match !== undefined,
  );

  // A unique match is required to identify the contract's chain unambiguously.
  if (found.length === 0) {
    throw new OpenSeaFetcherError(
      `OpenSea could not find contract ${address} on the configured chains.`,
    );
  }
  if (found.length > 1) {
    throw new OpenSeaFetcherError(
      `Contract ${address} exists on multiple configured chains; use an OpenSea asset link to specify the chain.`,
    );
  }

  return found[0]!;
}

/**
 * Parses an OpenSea contract payload, returning undefined when it is not a
 * record with a valid contract address. Optional chain and token-standard
 * metadata are included when present.
 */
function parseContract(value: unknown): OpenSeaDropContract | undefined {
  // Ignore malformed payloads and addresses before extracting metadata.
  if (!isRecord(value)) return undefined;
  const address = firstString(value, [
    "address",
    "contract_address",
    "contractAddress",
  ]);
  if (!address || !isAddress(address)) return undefined;

  // Resolve a configured chain ID when the payload provides a chain name.
  const chain = firstString(value, ["chain"]);
  const chainId = chain ? getConfiguredChainId(chain) : undefined;
  const tokenStandard = firstString(value, ["token_standard", "tokenStandard"]);

  // Omit optional fields that are unavailable in the OpenSea payload.
  return {
    address: getAddress(address),
    ...(chain ? { chain } : {}),
    ...(chainId !== undefined ? { chainId } : {}),
    ...(tokenStandard ? { tokenStandard } : {}),
  };
}

/**
 * Converts an untrusted OpenSea stage payload into the normalized stage shape.
 * Returns `undefined` for non-object payloads; otherwise, includes only fields
 * that can be read from the payload and preserves the original value in `raw`.
 */
function parseStage(value: unknown): OpenSeaDropStage | undefined {
  if (!isRecord(value)) return undefined;

  // Accept both API naming conventions for stage metadata.
  const uuid = firstString(value, ["uuid", "stage_uuid", "id"]);
  const label = firstString(value, ["label", "name"]);
  const type = firstString(value, ["type", "stage_type"]);
  const startTime = firstTime(value, ["startTime", "start_time"]);
  const endTime = firstTime(value, ["endTime", "end_time"]);
  const maxPerWallet = value.maxPerWallet ?? value.max_per_wallet;

  // Omit unavailable optional fields while retaining the original payload.
  return {
    ...(uuid ? { uuid } : {}),
    ...(label ? { label } : {}),
    ...(type ? {  type } : {}),
    ...(value.price !== undefined ? { price: value.price } : {}),
    ...(startTime !== undefined ? { startTime } : {}),
    ...(endTime !== undefined ? { endTime } : {}),
    ...(typeof Number(maxPerWallet) === "number" ? { maxPerWallet } : {maxPerWallet:"unknown"}),
    raw: value,
  };
}

/**
 * Normalizes an untrusted OpenSea drop response into the shape used by the
 * fetcher. It validates the response, accepts common API field names, collects
 * and deduplicates contract metadata, and preserves the original payload.
 */
function parseDrop(
  value: unknown,
  requestedSlug: string,
  resolvedContract?: OpenSeaDropContract,
): OpenSeaDropDetails {
  // Reject payloads that are not objects before attempting to read properties.
  if (!isRecord(value)) {
    throw new OpenSeaFetcherError("OpenSea returned an invalid drop response.");
  }

  // Prefer the API slug, then fall back to the slug supplied by the caller. 
  const collectionSlug =
    firstString(value, ["collectionSlug", "collection_slug", "slug"]) ??
    requestedSlug;

  // Collection name is required so the drop cannot be confused with another NFT.
  const collectionName = firstString(value, [
    "collectionName",
    "collection_name",
    "name",
  ]);
  if (!collectionName) {
    throw new OpenSeaFetcherError(
      "OpenSea drop response did not contain a collection name; cannot confirm the requested NFT.",
    );
  }

  // Parse all valid entries from the contracts array and discard malformed ones.
  const contractsValue = value.contracts;
  const contracts = Array.isArray(contractsValue)
    ? contractsValue
        .map(parseContract)
        .filter(
          (contract): contract is OpenSeaDropContract => contract !== undefined,
        )
    : [];

  // Also recognize contracts represented as a nested object or flat fields.
  const singleContract = parseContract(value.contract);
  const directContract = parseContract({
    address: value.contractAddress ?? value.contract_address,
    chain: value.chain,
    tokenStandard: value.tokenStandard ?? value.token_standard,
  });

  // Merge each additional contract without adding the same address and chain twice.
  for (const contract of [singleContract, directContract, resolvedContract]) {
    if (
      contract &&
      // Compare normalized addresses and chain names to identify duplicates.
      !contracts.some(
        (existing) =>
          existing.address.toLowerCase() === contract.address.toLowerCase() &&
          existing.chain === contract.chain,
      )
    ) {
      contracts.push(contract);
    }
  }

  // Normalize valid stage objects and omit malformed stage entries.
  const stagesValue = value.stages;
  const stages = Array.isArray(stagesValue)
    ? stagesValue
        .map(parseStage)
        .filter((stage): stage is OpenSeaDropStage => stage !== undefined)
    : [];

  // Read optional display fields using both common API naming conventions.
  const description = firstString(value, ["description"]);
  const openseaUrl = firstString(value, ["openseaUrl", "opensea_url"]);

  // Include optional fields only when present and retain the original response.
  return {
    collectionSlug,
    collectionName,
    ...(description ? { description } : {}),
    ...(openseaUrl ? { openseaUrl } : {}),
    contracts,
    stages,
    raw: value,
  };
}

/**
 * Fetches OpenSea drop details for a collection slug or contract address.
 * Contract inputs are first resolved to their collection slug, then the drop
 * details endpoint is queried and checked against the resolved contract.
 */
export async function fetchOpenSeaDrop(
  input: string,
  options: OpenSeaFetcherOptions,
): Promise<OpenSeaDropDetails> {
  // The API key is required for every request made by this fetcher.
  if (!options.apiKey.trim()) {
    throw new OpenSeaFetcherError("OpenSea API key is required.");
  }

  // Normalize the input so subsequent code can handle a slug or contract address.
  const resolvedInput = normalizeInput(input);
  let slug: string;
  let resolvedContract: OpenSeaDropContract | undefined;

  // Contract inputs require an additional lookup to determine the collection slug.
  if (resolvedInput.kind === "contract") {
    const match = await findContractCollection(
      resolvedInput.address,
      resolvedInput.chainSlug,
      options,
    );
    // Preserve both the collection slug and its resolved contract metadata.
    slug = match.slug;
    resolvedContract = match.contract;
  } else {
    // Slug inputs can be used directly by the drop details endpoint.
    slug = resolvedInput.slug;
  }

  /** Request the drop details, URL-encoding the slug as a path segment. */
  const response = await requestJson(
    `/drops/${encodeURIComponent(slug)}`,
    options,
  );
  /**  Convert the raw API payload into the normalized drop details shape. */
  const drop = parseDrop(response, slug, resolvedContract);

  // When lookup began with a contract, verify that the returned drop actually
  // contains that contract so stale or mismatched collection lookups are rejected.
  if (
    resolvedContract &&
    !drop.contracts.some(
      (contract) =>
        contract.address.toLowerCase() ===
        resolvedContract.address.toLowerCase(),
    )
  ) {
    throw new OpenSeaFetcherError(
      "The drop details did not include the contract address used to look it up.",
    );
  }

  // Return the normalized drop details after all validation has succeeded.
  return drop;
}
