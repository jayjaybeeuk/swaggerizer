/* How spec files compare with their `source` URLs. Kept out of types.ts so browser bundles don't get it. */
import type { ChangeReport } from "./types";


/** How a spec file compares with what its `source` URL serves now. */
export const LIVE_STATUS = {
  current: "current",
  behind: "behind",
  failed: "failed"
} as const;

export type LiveStatus = (typeof LIVE_STATUS)[keyof typeof LIVE_STATUS];

export interface LiveResult {
  id: string;
  status: LiveStatus;
  /** A pull rewrote the spec file. */
  updated: boolean;
  /** Contract differences between the file and live; absent when there was nothing to compare. */
  report?: ChangeReport;
  error?: string;
}
