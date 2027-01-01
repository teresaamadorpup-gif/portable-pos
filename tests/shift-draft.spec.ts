import { expect, test, type Page } from "@playwright/test";
import type { RegisterState } from "../src/lib/types";

// Run against a local demo: POS_TEST_APP_URL=http://localhost:3000 npx playwright test tests/shift-draft.spec.ts
test.use({ viewport: { width: 390, height: 844 } });

const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

async function fixture(page: Page, closed: boolean) {
  await page.goto(process.env.POS_TEST_APP_URL ?? "http://localhost:3000");
  await page.getByRole("button", { name: "Try the demo" }).click();
  await expect(page.getByRole("button", { name: "Account and settings" })).toBeVisible();
  await page.evaluate((closed) => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("portable-pos-register", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction("registers", "readwrite"), store = tx.objectStore("registers");
      const get = store.get("demo-register-v2");
      get.onsuccess = () => {
        const state = get.result as RegisterState;
        const items = [{ id: "milk", name: "Milk", unit: "L", onHand: 10 }, { id: "cup", name: "Cups", unit: "piece", onHand: 50 }];
        state.business!.settings.stockItems = items;
        state.business!.settings.checklist = [{ id: "qr", text: "Put out the QR stand" }, { id: "sign", text: "Hang the sign" }];
        const shift = state.shift!;
        shift.settings.stockItems = items;
        shift.stock = { milk: 10, cup: 50 };
        shift.openingCash = 0;
        state.bookings = state.bookings!.filter((b) => b.id === shift.bookingId).map((b) => ({
          ...b, place: { name: "Draft test" }, event: null, organizer: null,
          startsAt: new Date(Date.now() - 3600000).toISOString(), endsAt: new Date(Date.now() + 7200000).toISOString(),
          staff: [{ memberId: state.me!.memberId, name: state.me!.name, role: "cashier" as const }],
        }));
        state.expenses = [{ id: "rent", label: "Rent", amount: 1, source: "pocket", shiftId: shift.id, createdAt: new Date().toISOString() }];
        state.shifts = closed ? [] : [shift];
        if (closed) state.shift = null;
        state.sales = []; state.pending = [];
        store.put(state, "demo-register-v2");
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }), closed);
  await page.reload();
}

/** How many draft records this phone holds. */
const drafts = (page: Page) => page.evaluate(() => new Promise<number>((resolve, reject) => {
  const request = indexedDB.open("portable-pos-register", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const keys = request.result.transaction("settings").objectStore("settings").getAllKeys();
    keys.onsuccess = () => { request.result.close(); resolve(keys.result.filter((key) => Array.isArray(key) && key[2] === "draft").length); };
  };
}));

test("closing counts stay when the sheet closes, and clear once the shift is closed", async ({ page }) => {
  await fixture(page, false);
  await page.getByRole("button", { name: "Till", exact: true }).click();
  const start = page.getByRole("button", { name: "Count drawer and close", exact: true });
  const close = page.getByRole("dialog", { name: "Close shift", exact: true });
  const bills = close.getByRole("textbox", { name: /^How many .*100\.?0?0? bills$/ }).first();
  const milk = close.getByRole("textbox", { name: "How many L of Milk", exact: true });

  await start.click();
  await close.getByRole("button", { name: "Close", exact: true }).click();
  await start.click();
  await expect(close.getByRole("button", { name: "Coins and bills", exact: true })).toHaveAttribute("aria-pressed", "true");
  await bills.fill("3");
  await close.getByRole("switch", { name: "Count stock and prep" }).click();
  await close.getByLabel("Choose booth photos").setInputFiles({ name: "booth.png", mimeType: "image/png", buffer: pixel });
  await expect(close.getByRole("button", { name: "View booth photos 1" })).toBeVisible();
  // The last thing typed right before closing counts too.
  await milk.fill("4.5");
  await close.getByRole("button", { name: "Close", exact: true }).click();
  await expect(close).toHaveCount(0);

  const kept = async () => {
    await expect(bills).toHaveValue("3");
    await expect(milk).toHaveValue("4.5");
    await expect(close.getByRole("button", { name: "View booth photos 1" })).toBeVisible();
  };
  await start.click();
  await kept();
  await page.reload();
  await page.getByRole("button", { name: "Till", exact: true }).click();
  await start.click();
  await kept();

  await close.getByRole("button", { name: "Close shift and see report", exact: true }).click();
  const pin = page.getByRole("dialog", { name: "Owner PIN", exact: true });
  for (const digit of "1234") await pin.getByRole("button", { name: digit, exact: true }).click();
  await pin.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Report", exact: true })).toBeVisible();
  await expect.poll(() => drafts(page)).toBe(0);
});

test("opening counts stay when leaving the page, and clear once the till is open", async ({ page }) => {
  await fixture(page, true);
  const enter = async () => {
    await page.getByRole("button", { name: "Till", exact: true }).click();
    await page.getByRole("button", { name: /^Draft test/ }).click();
  };
  await enter();
  const cash = page.getByRole("textbox", { name: "Starting cash", exact: true });
  const tick = page.getByRole("checkbox", { name: "Put out the QR stand", exact: true });
  const milk = page.getByRole("textbox", { name: "How many L of Milk", exact: true });
  await page.getByRole("button", { name: "Type the total", exact: true }).click();
  await tick.click();
  await page.getByRole("switch", { name: "Count stock and prep" }).click();
  await milk.fill("7");
  await cash.fill("500");
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await page.getByRole("button", { name: /^Draft test/ }).click();
  const kept = async () => {
    await expect(cash).toHaveValue("500");
    await expect(milk).toHaveValue("7");
    await expect(tick).toHaveAttribute("aria-checked", "true");
  };
  await kept();
  await page.reload();
  await enter();
  await kept();
  await page.getByRole("checkbox", { name: "Hang the sign", exact: true }).click();
  await page.getByRole("button", { name: "Open till", exact: true }).click();
  await expect.poll(() => drafts(page)).toBe(0);
  await page.getByRole("button", { name: "Till", exact: true }).click();
  await expect(page.getByRole("button", { name: "Count drawer and close", exact: true })).toBeVisible();
});
