// Address formatting shared by the PO form, the PO list and the printed PO.
//
// Deliberately not a `.server` module: the PDF route renders these in the
// browser for print, and the list renders them client-side too.

export type AddressLike = {
  name?: string | null;
  contactName?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
};

const clean = (v: string | null | undefined) => (v ?? "").trim();

/**
 * The street-and-below part of an address, one entry per printed line, with
 * empty pieces dropped. The name is not included: callers display that
 * themselves, usually with different styling.
 *
 * "City, State ZIP" collapses correctly when any of the three is missing —
 * the seeded facilities have no zip code yet, and a dangling comma on a
 * printed purchase order looks like a bug to whoever receives it.
 */
export function addressLines(a: AddressLike | null | undefined): string[] {
  if (!a) return [];
  const lines: string[] = [];
  const contact = clean(a.contactName);
  if (contact) lines.push(contact);
  const l1 = clean(a.addressLine1);
  if (l1) lines.push(l1);
  const l2 = clean(a.addressLine2);
  if (l2) lines.push(l2);

  const city = clean(a.city);
  const state = clean(a.state);
  const zip = clean(a.postalCode);
  const cityState = [city, state].filter(Boolean).join(", ");
  const locality = [cityState, zip].filter(Boolean).join(" ");
  if (locality) lines.push(locality);

  const country = clean(a.country);
  if (country) lines.push(country);

  const phone = clean(a.phone);
  if (phone) lines.push(phone);
  const email = clean(a.email);
  if (email) lines.push(email);

  return lines;
}

/** True when there is anything at all to print below the name. */
export function hasAddress(a: AddressLike | null | undefined): boolean {
  return addressLines(a).length > 0;
}

/** Single-line form, for table cells and list rows. */
export function addressOneLine(a: AddressLike | null | undefined): string {
  return addressLines(a).join(", ");
}
