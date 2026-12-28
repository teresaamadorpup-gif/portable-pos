import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { loadRegister, mergeServer, queueCommand } from "../src/lib/register-store";
import type { RegisterResponse } from "../src/lib/types";
import { runCommand } from "../src/server/register";

const skip = !process.env.POS_TEST_DATABASE_URL && "Set POS_TEST_DATABASE_URL to a migrated local test database.";
const pin = "5193";

async function start() {
  process.env.DATABASE_URL = process.env.POS_TEST_DATABASE_URL;
  const user = crypto.randomUUID();
  const call = (input: object) => runCommand(user, { pin, ...input });
  await mergeServer(user, await call({ action: "setup", name: "Retry", currency: "USD", timeZone: "UTC" }));
  /** Send the oldest change saved on this phone. */
  const replay = async () => {
    const event = (await loadRegister(user)).pending[0];
    assert.ok(event.type === "command");
    return call({ action: "offlineCommand", request: event.request, approval: event.approval });
  };
  return { user, call, replay };
}

const shift = (day: number) => ({
  id: crypto.randomUUID(), startsAt: `2027-03-0${day}T02:00:00.000Z`, endsAt: `2027-03-0${day}T10:00:00.000Z`,
  place: { name: "Market" }, organizer: null, event: null, seats: 2, staff: [], rent: 0, quota: 0, incentive: 0,
});
const ids = (data: RegisterResponse) => data.bookings!.map((b) => b.id).sort();

test("sending the same shifts again adds only the ones that are missing", { skip }, async () => {
  const { call } = await start();
  const [one, two, three] = [shift(1), shift(2), shift(3)];
  await call({ action: "bulkBookings", bookings: [one, two] });
  assert.deepEqual(ids(await call({ action: "bulkBookings", bookings: [one, two] })), [one.id, two.id].sort());
  // Someone changed a saved shift before the retry arrived.
  await call({ action: "booking", booking: { ...one, seats: 4 } });
  const retried = await call({ action: "bulkBookings", bookings: [one, two, three] });
  assert.deepEqual(ids(retried), [one.id, two.id, three.id].sort());
  assert.equal(retried.bookings!.find((b) => b.id === one.id)!.seats, 4);
});

test("a shift saved online and retried offline is already done, unless someone changed it since", { skip }, async () => {
  const { user, call, replay } = await start();
  const me = (await loadRegister(user)).me!;
  const staff = [{ memberId: me.memberId, name: me.name, role: "cashier", salary: 45000 }] as const;
  const [same, edited] = [{ ...shift(1), staff: [...staff] }, shift(2)];
  await call({ action: "booking", booking: same });
  await queueCommand(user, { action: "booking", booking: same, pin });
  const { id } = (await loadRegister(user)).pending[0];
  const done = await replay();
  assert.deepEqual(ids(done), [same.id]);
  await mergeServer(user, done, [id]);

  await queueCommand(user, { action: "booking", booking: edited, pin });
  await call({ action: "booking", booking: { ...edited, seats: 5 } });
  await assert.rejects(replay(), /edited this business/);
});

test("a business added online and retried offline is added once", { skip }, async () => {
  const { user, call, replay } = await start();
  const setup = { id: crypto.randomUUID(), name: "Second", currency: "USD", timeZone: "UTC", pin: "8156" };
  await call({ action: "setup", ...setup });
  await queueCommand(user, { action: "createBusiness", ...setup });
  assert.deepEqual((await replay()).businesses?.map((b) => b.name), ["Retry", "Second"]);
});
