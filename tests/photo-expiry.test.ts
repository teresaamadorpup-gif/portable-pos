import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { getDb } from "../src/server/db";
import { purgeOldProofs, saveImage } from "../src/server/images";
import { runCommand } from "../src/server/register";
import { images } from "../src/server/schema";
import { shiftNow } from "./schedule";

const skip = !process.env.POS_TEST_DATABASE_URL;
if (!skip) process.env.DATABASE_URL = process.env.POS_TEST_DATABASE_URL;

const idOf = (url: string) => url.split("/").at(-1)!;
const age = (ids: string[], hours: number) => getDb().update(images)
  .set({ createdAt: new Date(Date.now() - hours * 3_600_000).toISOString() }).where(inArray(images.id, ids));
const kept = async (ids: string[]) =>
  (await getDb().select({ id: images.id }).from(images).where(inArray(images.id, ids))).map((row) => row.id).sort();

async function register() {
  const id = randomUUID(), pin = "6734";
  const call = (input: object) => runCommand(id, { pin, ...input });
  const { business } = await call({ action: "setup", name: "Old photos", currency: "USD", timeZone: "UTC" });
  await call({ action: "menu", menu: [{ id: "coffee", name: "Coffee", category: "Drinks", price: 200, groups: [] }] });
  return { actor: { id, businessId: business!.id }, call, pin };
}

test("only receipt, proof and booth photos are deleted, and only after 24 hours", { skip }, async () => {
  const { actor } = await register();
  const bytes = () => randomBytes(2000);
  const receipt = idOf(await saveImage(actor, "image/jpeg", bytes(), true));
  const booth = idOf(await saveImage(actor, "image/jpeg", bytes(), true, false, randomUUID()));
  const recent = idOf(await saveImage(actor, "image/jpeg", bytes(), true));
  const document = idOf(await saveImage(actor, "image/jpeg", bytes(), true, false, undefined, true));
  const face = idOf(await saveImage(actor, "image/jpeg", bytes(), false, true));
  const menu = idOf(await saveImage(actor, "image/jpeg", bytes()));
  await age([receipt, booth], 25);
  await age([recent], 23);
  await age([document, face, menu], 24 * 400);
  await purgeOldProofs();
  assert.deepEqual(await kept([receipt, booth, recent, document, face, menu]), [recent, document, face, menu].sort());
});

test("one clean-up stops at its limit and takes the oldest first", { skip }, async () => {
  const { actor } = await register();
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push(idOf(await saveImage(actor, "image/jpeg", randomBytes(500), true)));
  // Older than anything another test leaves behind.
  await Promise.all(ids.map((id, i) => age([id], 24 * 5000 - i)));
  await purgeOldProofs(2);
  assert.deepEqual(await kept(ids), [ids[2]]);
  await purgeOldProofs();
  assert.deepEqual(await kept(ids), []);
});

test("a till change retried a day later still finds its booth photo", { skip }, async () => {
  const { actor, call, pin } = await register();
  const photo = randomBytes(2000), waiting = randomUUID(), gone = randomUUID();
  for (const id of [waiting, gone]) await saveImage(actor, "image/jpeg", photo, true, false, id);
  await age([waiting, gone], 25);
  // The phone sends the photo again before it retries, which starts its 24 hours over.
  const address = await saveImage(actor, "image/jpeg", photo, true, false, waiting);
  await purgeOldProofs();
  assert.deepEqual(await kept([waiting, gone]), [waiting]);
  // One that was already deleted is simply stored again.
  const again = await saveImage(actor, "image/jpeg", photo, true, false, gone);
  const bookingId = await shiftNow(call, pin);
  const opened = await call({ action: "open", openingCash: 0, stock: {}, checked: [], bookingId, deviceId: "till", openingPhotos: [address, again] });
  assert.deepEqual(opened.shift!.openingPhotos, [address, again]);
});
