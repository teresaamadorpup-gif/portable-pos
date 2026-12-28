import { and, eq, gt, sql } from "drizzle-orm";
import { SHIFT_CODE, shortCode, TEAM_CODE } from "../lib/join-link";
import type { LinkPreview } from "../lib/types";
import { getDb } from "./db";
import { bookings, businesses, members } from "./schema";

/*
 * What a link shows before sign-in. The codes are the secret, so a preview carries only what the
 * person holding the link is meant to see: the business's name and branding, their own name on
 * an invite, and where and when a shared shift is. Never pay, rent, quotas, emails or teammates.
 */

/** Only what a preview shows. A whole business row carries its menu and settings, about 25 KB. */
const brandColumns = {
  id: businesses.id,
  ownerId: businesses.ownerId,
  name: businesses.name,
  timeZone: businesses.timeZone,
  logo: sql<string | null>`${businesses.settings}->>'logo'`,
  brand: sql<string | null>`${businesses.settings}->>'brand'`,
};

function brandOf({ name, logo, brand }: { name: string; logo: string | null; brand: string | null }): LinkPreview["business"] {
  return {
    name,
    ...(logo ? { logo } : {}),
    ...(brand && /^#[0-9a-f]{6}$/i.test(brand) ? { brand } : {}),
  };
}

/** An /i/ link: a pending invite (whose business, who invited, and who it is for) or the team's open link. */
export async function invitePreview(code: string): Promise<LinkPreview | null> {
  const db = getDb();
  const [row] = await db
    .select({ member: { userId: members.userId, name: members.name, owner: members.owner }, business: brandColumns })
    .from(members)
    .innerJoin(businesses, eq(businesses.id, members.businessId))
    .where(eq(members.inviteCode, code));
  if (row?.member.userId) return null;
  const business = row?.business ??
    (await db.select(brandColumns).from(businesses).where(eq(businesses.teamInviteCode, code)))[0];
  if (!business) return null;
  const [owner] = await db
    .select({ name: members.name })
    .from(members)
    .where(and(eq(members.businessId, business.id), eq(members.userId, business.ownerId)));
  return {
    business: brandOf(business),
    invite: {
      ...(row ? { name: row.member.name } : {}),
      owner: row?.member.owner ?? false,
      ...(owner?.name ? { invitedBy: owner.name } : {}),
    },
  };
}

/**
 * A shared /j/ shift link. Short codes are cut from the ids, so the shift is found among
 * shifts that have not ended a day ago. Team-only codes are short enough to guess, so they
 * get no preview.
 */
export async function shiftPreview(code: string): Promise<LinkPreview | null> {
  if (code.length !== TEAM_CODE + SHIFT_CODE) return null;
  const team = code.slice(0, TEAM_CODE);
  const shift = code.slice(TEAM_CODE);
  const db = getDb();
  const upcoming = await db
    .select({ id: bookings.id, businessId: bookings.businessId })
    .from(bookings)
    .where(gt(bookings.endsAt, new Date(Date.now() - 86_400_000).toISOString()));
  const match = upcoming.find((b) => shortCode(b.id, SHIFT_CODE) === shift && shortCode(b.businessId, TEAM_CODE) === team);
  if (!match) return null;
  const [row] = await db
    .select({ booking: bookings, business: brandColumns })
    .from(bookings)
    .innerJoin(businesses, eq(businesses.id, bookings.businessId))
    .where(eq(bookings.id, match.id));
  if (!row) return null;
  const b = row.booking;
  return {
    business: brandOf(row.business),
    shift: {
      startsAt: new Date(b.startsAt).toISOString(),
      endsAt: new Date(b.endsAt).toISOString(),
      timeZone: row.business.timeZone,
      ...(b.place?.name ? { place: b.place.name } : {}),
      ...(b.event?.name ? { event: b.event.name } : {}),
      seats: b.seats,
      taken: Math.min(b.staff.length, b.seats),
    },
  };
}
