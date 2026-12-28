import { EVIDENCE_PHOTO_EDGE, EVIDENCE_PHOTO_TARGET_BYTES, MAX_EVIDENCE_PHOTO_BYTES } from "./photo-limits";

/** Shrink an image so it can sync and cache offline. */
export async function compressPhoto(file: File, size = 640, quality = 0.8, type = "image/jpeg", maxBytes = 380_000, hardLimit = maxBytes): Promise<Blob> {
  if (!file.type.startsWith("image/")) throw Error("Choose a photo.");
  const bitmap = await createImageBitmap(file).catch(() => {
    throw Error("That photo couldn't be read. Try another.");
  });
  const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("This browser can't resize photos.");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  let smallest: Blob | null = null;
  for (let q = quality; q >= 0.4; q -= 0.15) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, q));
    if (blob && (!smallest || blob.size < smallest.size)) smallest = blob;
    if (smallest && smallest.size <= maxBytes) break;
  }
  canvas.width = canvas.height = 0;
  if (smallest && smallest.size <= hardLimit) return smallest;
  throw Error("That photo is too large. Try another.");
}

/**
 * Keep a receipt or ID readable in as little space as possible: these photos are most of the database.
 * One that can't get down to the target is still kept, up to what the server takes. Never upscale a source.
 */
export function compressEvidencePhoto(file: File) {
  return compressPhoto(file, EVIDENCE_PHOTO_EDGE, 0.75, "image/jpeg", EVIDENCE_PHOTO_TARGET_BYTES, MAX_EVIDENCE_PHOTO_BYTES - 20_000);
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function dataUrlToBlob(url: string): Blob {
  const [head, body] = url.split(",");
  const type = head.match(/^data:([^;]+)/)?.[1] ?? "image/jpeg";
  const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type });
}
