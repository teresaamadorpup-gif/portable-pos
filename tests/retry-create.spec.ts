import { expect, test, type Page } from "@playwright/test";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../src/server/db";
import { RegisterError } from "../src/server/errors";
import { runCommand } from "../src/server/register";
import { bookings, businesses, members } from "../src/server/schema";

/**
 * The real form against the real server code: the request is saved, its reply is dropped,
 * and the person taps the button again.
 */
const appUrl = process.env.POS_TEST_APP_URL ?? "http://localhost:3000";
const pin = "4827";

test.skip(
  !process.env.POS_TEST_MOCK_AUTH || !process.env.POS_TEST_DATABASE_URL,
  "Use a local app started with test Supabase settings, POS_TEST_MOCK_AUTH=1 and POS_TEST_DATABASE_URL.",
);
test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

async function signIn(page: Page, loseFirst: string) {
  process.env.DATABASE_URL = process.env.POS_TEST_DATABASE_URL;
  const userId = crypto.randomUUID();
  const email = userId + "@example.test";
  const first = await runCommand(userId, { action: "setup", name: "First stall", currency: "USD", timeZone: "UTC", pin });
  await runCommand(userId, { action: "completeOnboarding" });

  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const user = { id: userId, email, aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {} };
  await page.route("**/auth/v1/**", (route) => {
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (route.request().url().includes("/user")) return route.fulfill({ json: user, headers });
    return route.fulfill({ headers, json: {
      access_token: [encode({ typ: "JWT", alg: "HS256" }),
        encode({ sub: userId, iat: now, exp: now + 3600, amr: [{ method: "password", timestamp: now }] }), "test"].join("."),
      refresh_token: "test", expires_in: 3600, token_type: "bearer", user,
    } });
  });
  let lost = 0;
  await page.route("**/api/pos", async (route) => {
    const command = route.request().postDataJSON();
    try {
      const reply = await runCommand({ id: userId, email, businessId: route.request().headers()["x-business-id"] }, command);
      if (command.action === loseFirst && !lost++) return await route.abort();
      await route.fulfill({ json: reply });
    } catch (error) {
      if (!(error instanceof RegisterError)) throw error;
      await route.fulfill({ status: error.status, json: { error: error.message } });
    }
  });

  await page.goto(appUrl);
  const field = page.getByLabel("Email", { exact: true });
  const method = page.getByRole("button", { name: "Continue with email" });
  await field.or(method).first().waitFor();
  if (!(await field.isVisible())) await method.click();
  await field.fill(email);
  await page.getByLabel("Password", { exact: true }).fill("test-password");
  await page.locator("button[type=submit]").click();
  await expect(page.getByRole("button", { name: /Switch business, now First stall/ })).toBeVisible();
  return { userId, businessId: first.business!.id };
}

async function enterPin(page: Page) {
  const sheet = page.getByRole("dialog", { name: "Owner PIN" });
  await expect(sheet).toBeVisible();
  await page.keyboard.type(pin);
  await sheet.getByRole("button", { name: "Confirm" }).click();
}

const savedShifts = (businessId: string) => getDb().select({ id: bookings.id }).from(bookings).where(eq(bookings.businessId, businessId));
const savedBusinesses = (userId: string) => getDb().select({ name: businesses.name }).from(businesses).where(eq(businesses.ownerId, userId));
const savedInvites = (businessId: string) => getDb().select({ id: members.id, name: members.name }).from(members)
  .where(and(eq(members.businessId, businessId), isNull(members.userId)));
const lostReply = (page: Page) => page.getByText(/Couldn't confirm the save/);

async function openShiftForm(page: Page, item: string, title: string) {
  await page.getByRole("button", { name: "Shifts", exact: true }).click();
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("menuitem", { name: item }).click();
  return page.getByRole("dialog", { name: title, exact: true });
}

test("a new shift retried after a lost reply is saved once", async ({ page }) => {
  const { businessId } = await signIn(page, "booking");
  const form = await openShiftForm(page, "Add a shift", "New shift");
  await form.getByRole("button", { name: "Add shift", exact: true }).click();
  await enterPin(page);
  await expect(lostReply(page)).toBeVisible();
  expect(await savedShifts(businessId)).toHaveLength(1);

  await form.getByRole("button", { name: "Add shift", exact: true }).click();
  await enterPin(page);
  await expect(form).toHaveCount(0);
  expect(await savedShifts(businessId)).toHaveLength(1);

  // The next form is another shift.
  const next = await openShiftForm(page, "Add a shift", "New shift");
  await next.getByRole("button", { name: "Add shift", exact: true }).click();
  await expect(next).toHaveCount(0);
  expect(await savedShifts(businessId)).toHaveLength(2);
});

test("many shifts retried after a lost reply are saved once each", async ({ page }) => {
  const { businessId } = await signIn(page, "bulkBookings");
  const form = await openShiftForm(page, "Add bulk", "Add many shifts");
  await form.getByRole("button", { name: "Add 7 shifts", exact: true }).click();
  await enterPin(page);
  await expect(lostReply(page)).toBeVisible();
  expect(await savedShifts(businessId)).toHaveLength(7);

  await form.getByRole("button", { name: "Add 7 shifts", exact: true }).click();
  await enterPin(page);
  await expect(form).toHaveCount(0);
  expect(await savedShifts(businessId)).toHaveLength(7);
});

async function fillBusiness(page: Page, name: string) {
  await page.getByRole("button", { name: /^Switch business/ }).first().click();
  await page.getByRole("dialog", { name: "Your businesses" }).getByRole("button", { name: "Add", exact: true }).click();
  await page.getByLabel("Business name").fill(name);
  await page.getByLabel(/^Owner PIN/).fill(pin);
}

test("a business retried after a lost reply is added once", async ({ page }) => {
  const { userId } = await signIn(page, "setup");
  await fillBusiness(page, "Second stall");
  await page.locator("form button.btn").click();
  await expect(lostReply(page)).toBeVisible();
  expect(await savedBusinesses(userId)).toHaveLength(2);

  await page.locator("form button.btn").click();
  await expect(page.getByLabel("Business name")).toHaveCount(0);
  expect(await savedBusinesses(userId)).toHaveLength(2);
});

test("leaving the business form after a lost reply starts a different business", async ({ page }) => {
  const { userId } = await signIn(page, "setup");
  await fillBusiness(page, "Second stall");
  await page.locator("form button.btn").click();
  await expect(lostReply(page)).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("dialog", { name: "Your businesses" }).getByRole("button", { name: "Close", exact: true }).click();

  await fillBusiness(page, "Third stall");
  await page.locator("form button.btn").click();
  await expect(page.getByLabel("Business name")).toHaveCount(0);
  expect((await savedBusinesses(userId)).map((b) => b.name).sort()).toEqual(["First stall", "Second stall", "Third stall"]);
});

test("a business retried offline after a lost reply is added once", async ({ page, context }) => {
  const { userId } = await signIn(page, "setup");
  await fillBusiness(page, "Second stall");
  await page.locator("form button.btn").click();
  await expect(lostReply(page)).toBeVisible();

  await context.setOffline(true);
  await page.locator("form button.btn").click();
  await expect(page.getByLabel("Business name")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Register sync" })).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByRole("region", { name: "Register sync" })).toHaveCount(0);
  expect(await savedBusinesses(userId)).toHaveLength(2);
});

async function openInviteForm(page: Page) {
  await page.getByRole("dialog", { name: "Invite to the team" }).getByRole("button", { name: /Invite one person/ }).click();
  return page.getByRole("dialog", { name: "Invite someone" });
}

test("an invite without an email retried after a lost reply adds one person", async ({ page }) => {
  const { businessId } = await signIn(page, "invite");
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("button", { name: /^Team\b/ }).click();
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  const form = await openInviteForm(page);
  await form.getByRole("textbox", { name: "Name", exact: true }).fill("Pat");
  await form.getByRole("button", { name: "Create", exact: true }).click();
  await enterPin(page);
  await expect(lostReply(page)).toBeVisible();
  expect(await savedInvites(businessId)).toHaveLength(1);

  await form.getByRole("button", { name: "Create", exact: true }).click();
  await enterPin(page);
  await expect(form).toHaveCount(0);
  expect(await savedInvites(businessId)).toHaveLength(1);

  // The next form is another person, even with the same name.
  await page.getByRole("dialog", { name: "Pat", exact: true }).getByRole("button", { name: "Close", exact: true }).click();
  const next = await openInviteForm(page);
  await next.getByRole("textbox", { name: "Name", exact: true }).fill("Pat");
  await next.getByRole("button", { name: "Create", exact: true }).click();
  await expect(next).toHaveCount(0);
  expect(await savedInvites(businessId)).toHaveLength(2);
});
