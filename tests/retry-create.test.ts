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

test("an invite sent again with the same id is one person, with what the form says now", { skip }, async () => {
  const { call } = await start();
  const invite = { action: "invite", id: crypto.randomUUID(), name: "Pat", email: "", rate: 450 };
  const people = (data: RegisterResponse) => data.team!.filter((m) => m.id !== data.me!.memberId).map(({ id, name, email, rate }) => ({ id, name, email, rate }));
  const first = await call(invite);
  const code = first.team!.find((m) => m.id === invite.id)?.inviteCode;
  assert.ok(code);
  const again = await call({ ...invite, name: "Pat Cruz", email: "pat@example.test", rate: 500 });
  assert.deepEqual(people(again), [{ id: invite.id, name: "Pat Cruz", email: "pat@example.test", rate: 500 }]);
  // A link that was already shared keeps working.
  assert.equal(again.team!.find((m) => m.id === invite.id)!.inviteCode, code);

  // Two people can still share a name.
  const other = await call({ ...invite, id: crypto.randomUUID() });
  assert.equal(people(other).length, 2);

  await runCommand(crypto.randomUUID(), { action: "acceptInvite", code });
  const joined = await call({ ...invite, name: "Someone else" });
  assert.equal(people(joined).length, 2);
  assert.equal(joined.team!.find((m) => m.id === invite.id)!.name, again.team!.find((m) => m.id === invite.id)!.name);
});

test("an invite saved online and retried offline is one person, with no link until it syncs", { skip }, async () => {
  const { user, call, replay } = await start();
  const invite = { action: "invite" as const, id: crypto.randomUUID(), name: "Pat", email: "", rate: 450 };
  await call(invite);
  await queueCommand(user, { ...invite, pin });
  const waiting = (await loadRegister(user)).team!.filter((m) => !m.joined);
  assert.deepEqual(waiting.map((m) => [m.id, m.inviteCode]), [[invite.id, undefined]]);
  const saved = (await replay()).team!.filter((m) => !m.joined);
  assert.deepEqual(saved.map((m) => m.id), [invite.id]);
  assert.ok(saved[0].inviteCode);
});

test("correcting the email on a retried invite stops the link sent to the first address", { skip }, async () => {
  const { call } = await start();
  const invite = { action: "invite", id: crypto.randomUUID(), name: "Pat", email: "typo@example.test", rate: 450 };
  const pending = (data: RegisterResponse) => data.team!.filter((m) => !m.joined);
  const [first] = pending(await call(invite));
  const [same] = pending(await call(invite));
  assert.equal(same.inviteCode, first.inviteCode);
  const [fixed] = pending(await call({ ...invite, email: "pat@example.test" }));
  assert.equal(fixed.email, "pat@example.test");
  await assert.rejects(runCommand(crypto.randomUUID(), { action: "acceptInvite", code: first.inviteCode }), /used or removed|no longer|new one/);
  await runCommand(crypto.randomUUID(), { action: "acceptInvite", code: fixed.inviteCode });
});
