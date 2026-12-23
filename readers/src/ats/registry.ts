// Single source of truth for which ATS vendors we support. Every dispatch
// in the app — URL detection, role fetching, UI affordances — goes through
// this file. Add a new vendor by writing an `<vendor>.ts` adapter and
// appending it to the `adapters` array below.
//
// Vendor ids are persisted to `companies.ats_vendor` and `ats_role_cache`
// rows, so they MUST never change once shipped. All lowercase, no
// separators or suffixes (`greenhouse`, not `green_house` or `greenhouse_io`).

import type { AtsAdapter, AtsUrlParts } from "./types";
import { greenhouseAdapter } from "./greenhouse";
import { leverAdapter } from "./lever";
import { ashbyAdapter } from "./ashby";
import { smartrecruitersAdapter } from "./smartrecruiters";
import { workableAdapter } from "./workable";
import { workdayAdapter } from "./workday";
import { gemAdapter } from "./gem";
import { ripplingAdapter } from "./rippling";
import { teamtailorAdapter } from "./teamtailor";
import { breezyAdapter } from "./breezy";
import { oraclecloudAdapter } from "./oraclecloud";
import { eightfoldAdapter } from "./eightfold";
import { collageAdapter } from "./collage";
import { careerpuckAdapter } from "./careerpuck";
import { polymerAdapter } from "./polymer";
import { doverAdapter } from "./dover";
import { jibeapplyAdapter } from "./jibeapply";
import { notionAdapter } from "./notion";
import { jobviteAdapter } from "./jobvite";
import { ultiproAdapter } from "./ultipro";
import { adpmyjobsAdapter } from "./adpmyjobs";
import { adpwfnAdapter } from "./adpwfn";
import { paycomAdapter } from "./paycom";
import { csodAdapter } from "./csod";
import { taleoAdapter } from "./taleo";
import { trakstarAdapter } from "./trakstar";
import { applicantproAdapter } from "./applicantpro";
import { clearcompanyAdapter } from "./clearcompany";
import { prevueapsAdapter } from "./prevueaps";
import { avatureAdapter } from "./avature";
import { jazzhrAdapter } from "./jazzhr";
import { zohorecruitAdapter } from "./zohorecruit";
import { successfactorsclassicAdapter } from "./successfactorsclassic";
import { recruiteeAdapter } from "./recruitee";
import { personioAdapter } from "./personio";
import { joinAdapter } from "./join";
import { homerunAdapter } from "./homerun";
import { taleezAdapter } from "./taleez";
import { pinpointAdapter } from "./pinpoint";
import { factorialAdapter } from "./factorial";
import { hirehiveAdapter } from "./hirehive";
import { softgardenAdapter } from "./softgarden";
import { varbiAdapter } from "./varbi";
import { neogovAdapter } from "./neogov";
import { applitrackAdapter } from "./applitrack";
import { pageupAdapter } from "./pageup";
import { darwinboxAdapter } from "./darwinbox";
import { hiringroomAdapter } from "./hiringroom";
import { mokahrAdapter } from "./mokahr";

const adapters: AtsAdapter[] = [
  greenhouseAdapter,
  leverAdapter,
  ashbyAdapter,
  smartrecruitersAdapter,
  workableAdapter,
  workdayAdapter,
  gemAdapter,
  ripplingAdapter,
  teamtailorAdapter,
  breezyAdapter,
  oraclecloudAdapter,
  eightfoldAdapter,
  collageAdapter,
  careerpuckAdapter,
  polymerAdapter,
  doverAdapter,
  jibeapplyAdapter,
  notionAdapter,
  jobviteAdapter,
  ultiproAdapter,
  adpmyjobsAdapter,
  adpwfnAdapter,
  paycomAdapter,
  csodAdapter,
  taleoAdapter,
  trakstarAdapter,
  applicantproAdapter,
  clearcompanyAdapter,
  prevueapsAdapter,
  avatureAdapter,
  jazzhrAdapter,
  zohorecruitAdapter,
  successfactorsclassicAdapter,
  recruiteeAdapter,
  personioAdapter,
  joinAdapter,
  homerunAdapter,
  taleezAdapter,
  pinpointAdapter,
  factorialAdapter,
  hirehiveAdapter,
  softgardenAdapter,
  varbiAdapter,
  neogovAdapter,
  applitrackAdapter,
  pageupAdapter,
  darwinboxAdapter,
  hiringroomAdapter,
  mokahrAdapter,
];

const byVendor: Map<string, AtsAdapter> = new Map(adapters.map((a) => [a.vendor, a]));

/**
 * Look up the adapter for a vendor id. Returns null if the vendor is
 * unknown (companies have an ats_vendor that the registry doesn't
 * recognize — could happen if a vendor was removed without a backfill).
 */
export function getAdapter(vendor: string | null | undefined): AtsAdapter | null {
  if (!vendor) return null;
  return byVendor.get(vendor) ?? null;
}

/**
 * Try every adapter's URL parser in order; returns the first match.
 * Returns null if no adapter recognizes the URL.
 *
 * Most callers only need vendor + slug — the column shape we persist on
 * companies / discovery_cache. For callers that also need the optional
 * job id (e.g. add-by-URL), use `parseAtsUrl` instead.
 */
export function detectAtsVendor(
  atsUrl: string | null | undefined,
): { vendor: string; slug: string } | null {
  const parsed = parseAtsUrl(atsUrl);
  return parsed ? { vendor: parsed.adapter.vendor, slug: parsed.parts.slug } : null;
}

/**
 * Richer version of `detectAtsVendor` that returns the matched adapter
 * and the full `AtsUrlParts` (slug + optional jobId). Useful when the
 * caller wants to dispatch through the adapter (e.g. to build a
 * canonical board URL or focus a specific posting).
 */
export function parseAtsUrl(
  atsUrl: string | null | undefined,
): { adapter: AtsAdapter; parts: AtsUrlParts } | null {
  if (!atsUrl) return null;
  for (const adapter of adapters) {
    const parts = adapter.parseUrl(atsUrl);
    if (parts) return { adapter, parts };
  }
  return null;
}

/**
 * Snapshot of all registered vendor ids. Stable references are nice for
 * memoization, but the more important property is that every consumer
 * shares the same set instead of maintaining its own enumeration.
 */
export const KNOWN_VENDORS: ReadonlySet<string> = new Set(adapters.map((a) => a.vendor));

/**
 * For UI affordances that list supported vendors (e.g. the add-by-URL
 * dialog's error message), return the human-readable names in
 * registration order.
 */
export function knownVendorDisplayNames(): string[] {
  return adapters.map((a) => a.displayName);
}

/**
 * Returns the list of registered adapters. Use sparingly — most consumers
 * should go through `getAdapter` or `detectAtsVendor` instead of iterating
 * the array.
 */
export function listAdapters(): readonly AtsAdapter[] {
  return adapters;
}
