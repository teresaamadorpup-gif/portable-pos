export const MAX_PUBLIC_PHOTO_BYTES = 400_000;
/** What the server takes. Phones on an older version, and photos waiting offline, still send up to this. */
export const MAX_EVIDENCE_PHOTO_BYTES = 2_000_000;
export const EVIDENCE_PHOTO_EDGE = 1600;
export const EVIDENCE_PHOTO_TARGET_BYTES = 400_000;
/** The server deletes receipt, proof and booth photos this long after they upload. */
export const EVIDENCE_PHOTO_HOURS = 24;
export const PHOTO_GONE = `Photo deleted after ${EVIDENCE_PHOTO_HOURS} hours`;
/** The server doesn't have the photo, so asking again won't help. */
export class PhotoGone extends Error {
  constructor() { super(PHOTO_GONE + "."); }
}
