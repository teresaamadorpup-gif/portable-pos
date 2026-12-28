import { after } from "next/server";
import { authenticatedOwner } from "@/server/auth";
import { RegisterError } from "@/server/errors";
import { imageByteLimit, purgeOldProofs, saveImage } from "@/server/images";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  try {
    const actor = await authenticatedOwner(request);
    const params = new URL(request.url).searchParams;
    const proof = params.get("proof") === "1";
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > imageByteLimit(proof)) throw new RegisterError(413, "That photo is too large. Try again.");
    const data = Buffer.from(await request.arrayBuffer());
    const type = (request.headers.get("content-type") ?? "").split(";")[0].trim();
    const face = params.get("face") === "1";
    const url = await saveImage(actor, type, data, proof, face, params.get("id") ?? undefined, params.get("document") === "1");
    // New photos are what fill the database, so each one clears some old ones. It never holds up the upload.
    if (proof) after(() => purgeOldProofs().catch((error) =>
      console.error("Clearing old photos failed", error instanceof Error ? error.name : "UnknownError")));
    return Response.json({ url }, { headers });
  } catch (error) {
    if (error instanceof RegisterError)
      return Response.json({ error: error.message }, { status: error.status, headers });
    console.error("Image upload failed", error instanceof Error ? error.name : "UnknownError");
    return Response.json({ error: "The photo didn't upload. Try again when connected." }, { status: 503, headers });
  }
}
