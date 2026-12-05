/** Maximum number of ledger records displayed on one tip page. */
export const TIP_PAGE_SIZE = 15;

/** Lifetime of the invoker's tip pagination controls, in milliseconds. */
export const TIP_PAGE_TIMEOUT_MS = 120_000;

/** Maximum Combined reads while waiting for a verified worksheet balance. */
export const TIP_BALANCE_READ_ATTEMPTS = 8;

/** Delay between Combined recalculation checks, in milliseconds. */
export const TIP_BALANCE_READ_INTERVAL_MS = 2000;

/** Spreadsheet metadata key linking an atomic transfer to its durable ledger entry. */
export const TIP_METADATA_KEY = "botbito-tip-id";

/** Supported date ranges for the tip ledger; 30 days is the default. */
export const tipFilterChoices = [
  { name: "Last 7 days", value: "7" },
  { name: "Last 30 days", value: "30" },
  { name: "Last 90 days", value: "90" },
  { name: "All time", value: "all" },
] as const;
