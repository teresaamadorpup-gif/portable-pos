import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { connect, createServer, type AddressInfo } from "node:net";
import test from "node:test";
import { makeSale } from "../src/lib/domain";
import type { Product, RegisterResponse, Shift } from "../src/lib/types";
import { getDb } from "../src/server/db";
import { purgeOldProofs, readImage, readProof, saveImage } from "../src/server/images";
import { shortCode, SHIFT_CODE, TEAM_CODE } from "../src/lib/join-link";
import { shiftPreview } from "../src/server/link-preview";
import { bookings, shifts } from "../src/server/schema";
import { eq, gt } from "drizzle-orm";
import { runCommand, unchangedSince } from "../src/server/register";

/**
 * Supabase bills what Postgres sends, so this counts it: every query goes through a proxy on the way.
 * The register is the size of a busy real one, and each budget leaves room over what it costs today.
 */
const source = process.env.POS_TEST_DATABASE_URL;
const skip = !source && "Set POS_TEST_DATABASE_URL to a migrated local test database.";
const pin = "2718", kb = 1000;
let received = 0;

async function through(url: URL) {
  const port = Number(url.port || 5432), host = url.hostname;
  const proxy = createServer((phone) => {
    const database = connect(port, host);
    database.on("data", (chunk) => { received += chunk.length; });
    phone.pipe(database).pipe(phone);
    phone.on("error", () => database.destroy());
    database.on("error", () => phone.destroy());
  });
  await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready));
  url.hostname = "127.0.0.1";
  url.port = String((proxy.address() as AddressInfo).port);
  process.env.DATABASE_URL = url.href;
  return proxy;
}

async function cost<T>(label: string, budget: number, work: () => Promise<T>) {
  const before = received;
  const result = await work();
  const bytes = received - before;
  console.log(`${label}: ${(bytes / kb).toFixed(1)} KB`);
  if (!process.env.POS_TEST_TRAFFIC_REPORT)
    assert.ok(bytes <= budget, `${label} read ${bytes} bytes from the database. Its budget is ${budget}.`);
  return result;
}

const stockItems = Array.from({ length: 24 }, (_, n) => ({ id: `stock-${n}`, name: `Ingredient ${n}`, unit: "g", onHand: 100_000 }));
/** About 17 KB, like the largest real menu. */
const menuAt = (price: number): Product[] => Array.from({ length: 25 }, (_, n) => ({
  id: `item-${n}`, name: `Iced drink number ${n}`, category: "Coffee", price: price + n,
  groups: [{ id: `size-${n}`, name: "Size", required: false, options: Array.from({ length: 4 }, (_, o) => ({ id: `size-${n}-${o}`, name: `Size option ${o}`, price: o * 10 })) }],
  uses: Array.from({ length: 4 }, (_, u) => ({ stockId: `stock-${(n + u) % 24}`, amount: 10 + u })),
}));
const saleOn = (shift: Shift, menuVersion?: string) => {
  const sale = makeSale({ id: randomUUID(), shift, sequence: 1, cart: [{ productId: shift.menu[0].id, quantity: 1, optionIds: [] }],
    soldOut: [], tender: "cash", received: shift.menu[0].price, createdAt: new Date().toISOString() });
  return { type: "sale", id: sale.id, shiftId: shift.id, sale, menuVersion: menuVersion ?? shift.menuVersion ?? "opening" };
};

test("everyday use reads little from the database", { skip, timeout: 120_000 }, async (t) => {
  const proxy = await through(new URL(source!));
  t.after(async () => {
    await getDb().$client.end();
    proxy.close();
  });
  const owner = { id: randomUUID(), email: `owner-${randomUUID()}@example.com` }, deviceId = randomUUID();
  const send = (input: object): Promise<RegisterResponse> => runCommand(owner, { deviceId, pin, ...input });
  const setup = await send({ action: "setup", name: "Kape", currency: "PHP", timeZone: "Asia/Manila" });
  await send({ action: "settings", name: "Kape", currency: "PHP", timeZone: "Asia/Manila", settings: { ...setup.business!.settings, stockItems } });
  await send({ action: "menu", menu: menuAt(100) });
  const memberId = setup.me!.memberId;
  const open = async () => {
    const id = randomUUID();
    await send({ action: "booking", booking: { id, startsAt: new Date(Date.now() - 3600000).toISOString(), endsAt: new Date(Date.now() + 6 * 3600000).toISOString(),
      place: { name: "Legazpi Park" }, organizer: null, event: null, seats: 2, staff: [{ memberId, name: "Owner", role: "cashier" }], rent: 0, quota: 0, incentive: 0 } });
    return send({ action: "open", bookingId: id, openingCash: 0, stock: Object.fromEntries(stockItems.map((item) => [item.id, 100_000])) });
  };
  for (let n = 0; n < 30; n++) {
    const till = (await open()).shift!;
    await send({ action: "sync", till: till.id, events: [
      ...Array.from({ length: 20 }, () => saleOn(till)),
      ...Array.from({ length: 3 }, () => { const id = randomUUID(); return { type: "expense", id, shiftId: till.id,
        expense: { id, shiftId: till.id, createdAt: new Date().toISOString(), label: "Ice", amount: 100, source: "till" } }; }),
    ] });
    await send({ action: "close", till: till.id, shiftId: till.id, countedCash: 0, closingStock: Object.fromEntries(stockItems.map((item) => [item.id, 1])) });
  }
  const opening = (await open()).shift!;
  const till = opening.id;
  for (let n = 1; n <= 33; n++) await send({ action: "menu", till, menu: menuAt(100 + n) });

  let held = await send({ action: "bootstrap", till, known: null });
  // The first look registers this phone on the till.
  held = await send({ action: "bootstrap", till, known: held.revision });
  const poll = { action: "bootstrap", deviceId, till, known: held.revision };
  await cost("a poll with nothing new", 3 * kb, async () => assert.equal(await unchangedSince(owner, poll), true));
  const sold = await cost("saving one sale", 150 * kb, () => send({ action: "sync", till, known: held.revision, events: [saleOn(held.shift!)] }));
  assert.equal(sold.sales.length, 1);
  assert.equal(sold.sales[0].total, held.shift!.menu[0].price);
  await cost("another phone picking up that sale", 120 * kb, () => send({ action: "bootstrap", till, known: held.revision }));
  await cost("changing the menu while a till is open", 230 * kb, () => send({ action: "menu", till, known: sold.revision, menu: menuAt(200) }));

  // Every menu the till has had is still stored whole, though everyday reads leave them behind.
  const history = async () => (await getDb().select({ menuHistory: shifts.menuHistory }).from(shifts).where(eq(shifts.id, till)))[0].menuHistory;
  const kept = await history();
  assert.deepEqual(kept.map((revision) => revision.previousMenu[0].price), Array.from({ length: 34 }, (_, n) => 100 + n));
  for (const revision of kept) {
    assert.ok(revision.previousMenu.every((item) => item.name && item.groups.length === 1));
    assert.ok(Date.parse(revision.appliedAt));
  }

  // A sale rung up before a menu edit still gets the price its customer saw.
  const priceOf = async (menuVersion: string | undefined, createdAt = new Date().toISOString()) => {
    const late = saleOn({ ...opening, menu: menuAt(1) }, menuVersion ?? "opening");
    // Phones don't set the price: the server works it out from the version.
    const { subtotal: _subtotal, ...sale } = { ...late.sale, received: 10_000, createdAt };
    const event = { ...late, sale, menuVersion };
    return (await send({ action: "sync", till, known: null, events: [event] })).sales.find((saved) => saved.id === late.id)!.total;
  };
  assert.equal(await priceOf("opening"), 100);
  assert.equal(await priceOf(kept[9].id), 110);
  assert.equal(await priceOf(kept.at(-1)!.id), 200);
  // Older app versions send only a time.
  assert.equal(await priceOf(undefined, opening.openedAt), 100);
  assert.equal(await priceOf(undefined), 200);
  await assert.rejects(priceOf(randomUUID()), { status: 409 });
  await send({ action: "close", till, shiftId: till, countedCash: 0, closingStock: Object.fromEntries(stockItems.map((item) => [item.id, 1])) });
  const closed = (await send({ action: "bootstrap", till, known: null })).shifts.find((shift) => shift.id === till)!;
  await send({ action: "reopen", till, shiftId: till, closedAt: closed.closedAt });
  assert.deepEqual(await history(), kept);
  await send({ action: "close", till, shiftId: till, countedCash: 0, closingStock: Object.fromEntries(stockItems.map((item) => [item.id, 1])) });
  // With no edits there is nothing to look the version up in, so it is still refused.
  const plain = (await open()).shift!;
  await assert.rejects(send({ action: "sync", till: plain.id, events: [saleOn(plain, randomUUID())] }), { status: 409 });
  const code = shortCode(setup.business!.id, TEAM_CODE) + shortCode(plain.bookingId!, SHIFT_CODE);
  // It looks through every business's upcoming shifts, so the budget grows with them: two ids each.
  const upcoming = await getDb().$count(bookings, gt(bookings.endsAt, new Date(Date.now() - 86_400_000).toISOString()));
  assert.equal((await cost("opening a shared shift link", 5 * kb + upcoming * 120, () => shiftPreview(code)))!.business.name, "Kape");

  const photo = randomBytes(500 * kb);
  const proof = (await saveImage(owner, "image/jpeg", photo, true)).split("/").at(-1)!;
  const again = randomUUID();
  await saveImage(owner, "image/jpeg", photo, true, false, again);
  await cost("sending a 500 KB photo again", 40 * kb, () => saveImage(owner, "image/jpeg", photo, true, false, again));
  await assert.rejects(saveImage(owner, "image/jpeg", photo.subarray(1), true, false, again), { status: 409 });
  await cost("clearing old photos", 2 * kb, () => purgeOldProofs());
  const picture = (await saveImage(owner, "image/jpeg", photo.subarray(0, 60 * kb))).split("/").at(-1)!;
  assert.ok((await cost("opening a 500 KB receipt photo", 700 * kb, () => readProof(owner, proof)))!.data.equals(photo));
  assert.ok((await cost("opening a 60 KB menu photo", 90 * kb, () => readImage(picture)))!.data.equals(photo.subarray(0, 60 * kb)));
});
