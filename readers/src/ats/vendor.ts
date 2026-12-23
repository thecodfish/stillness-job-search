// Thin re-export from the registry — kept as its own module because the
// rest of the app already imports `detectAtsVendor` from this path. New
// code should prefer importing from `./registry` directly.

export { detectAtsVendor } from "./registry";

export type AtsVendorInfo = {
  vendor: string;
  slug: string;
};
