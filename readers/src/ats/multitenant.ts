// Known multi-tenant ATS hosts that scatter their customers across
// per-customer subdomains. Used by the admin "Unsupported ATS hosts"
// widget to collapse rows like `brex.wd5.myworkdayjobs.com` and
// `acme.wd1.myworkdayjobs.com` into a single "Workday" bucket so the
// signal is readable.
//
// Add entries as you discover new vendors in real user data. The
// canonical suffix is the longest stable shared host suffix
// (everything from the leftmost shared dot onward).

export type MultitenantAtsVendor = {
  /** Host suffix to match; must include the leading dot. */
  suffix: string;
  /** Human-readable label shown in the admin widget. */
  label: string;
};

export const MULTITENANT_ATS_SUFFIXES: MultitenantAtsVendor[] = [
  // .myworkdayjobs.com used to live here; removed once the Workday
  // adapter shipped. Existing companies with NULL ats_vendor and a
  // Workday URL will be picked up by re-discovery; new ones route
  // through the adapter directly. Teamtailor and Breezy HR left the same
  // way when their adapters shipped (AZI-293), Eightfold with AZI-294, and
  // Jobvite and Paycom with AZI-298, Recruitee and Pinpoint with AZI-299.
  { suffix: ".icims.com", label: "iCIMS" },
  { suffix: ".bamboohr.com", label: "BambooHR" },
  { suffix: ".successfactors.com", label: "SuccessFactors (SAP)" },
  { suffix: ".jobs2web.com", label: "Jobs2Web" },
];

/**
 * Find the multi-tenant vendor entry whose suffix matches the given
 * hostname. Longest suffix wins so future overlapping entries resolve
 * to the most specific one. Returns null when no suffix matches.
 */
export function matchMultitenantVendor(
  host: string,
): MultitenantAtsVendor | null {
  const lower = host.toLowerCase();
  let best: MultitenantAtsVendor | null = null;
  for (const v of MULTITENANT_ATS_SUFFIXES) {
    if (lower.endsWith(v.suffix.toLowerCase())) {
      if (!best || v.suffix.length > best.suffix.length) best = v;
    }
  }
  return best;
}
