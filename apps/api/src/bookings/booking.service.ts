import { Inject, Injectable, Logger } from "@nestjs/common"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import type {
  CreateBookingInput,
  BookingStatus,
  BookingAction,
} from "@pms/contracts"
import type { Database } from "@pms/db"
import {
  bookingEvents,
  bookings,
  channels,
  guests,
  properties,
  roomBlocks,
  roomTypes,
  rooms,
} from "@pms/db"
import { addDays, nightsBetween, overlaps } from "@pms/domain"
import {
  occupyingStatuses,
  allowedTransitions,
  canTransition,
} from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name)

  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * ---------------------------------------------------------------------
   * Seeded defect D3 (TASKS.md, hidden tests #1/#2/#3):
   * availability is checked, then the row is inserted. Two requests can both
   * pass the check and race to the insert; there is no transaction, no lock,
   * and a constraint violation surfaces as HTTP 500 instead of 409.
   * ---------------------------------------------------------------------
   */
    async createBooking(input: CreateBookingInput) {
    const property = await this.property()
    const channelCode = input.source === "walkin" ? "walkin" : "direct"
    const channel = await this.channel(channelCode)

    if (!channel) {
      throw new DomainError("channel_unknown", "Channel not configured", 500)
    }

    // Check availability before creating the guest.
    const room = await this.findFreeRoom(
      property.id,
      input.roomTypeId,
      input.checkIn,
      input.checkOut,
    )

    if (!room) {
      throw new DomainError(
        "room_unavailable",
        "No room of that category is free for those dates",
        409,
      )
    }

    const type = await this.db.query.roomTypes.findFirst({
      where: eq(roomTypes.id, input.roomTypeId),
    })

    const holdExpiresAt = input.hold
      ? new Date(
          Date.now() +
            Number(process.env.HOLD_TTL_MINUTES ?? 30) * 60_000,
        )
      : null

    try {
      const bookingId = await this.db.transaction(async (tx) => {
        const [guest] = await tx
          .insert(guests)
          .values({
            name: input.guest.name,
            email: input.guest.email ?? null,
            phone: input.guest.phone ?? null,
          })
          .returning()

        const [booking] = await tx
          .insert(bookings)
          .values({
            propertyId: property.id,
            roomId: room.id,
            roomTypeId: input.roomTypeId,
            guestId: guest!.id,
            channelId: channel.id,
            checkIn: input.checkIn,
            checkOut: input.checkOut,
            status: input.hold ? "hold" : "confirmed",
            adults: input.adults,
            children: input.children,
            rateCents:
              (type?.baseRateCents ?? 0) *
              nightsBetween(input.checkIn, input.checkOut),
            currency: property.currency,
            holdExpiresAt,
            notes: input.notes ?? null,
          })
          .returning()

        await tx.insert(bookingEvents).values({
          bookingId: booking!.id,
          propertyId: property.id,
          type: "created",
          actor: input.source === "walkin" ? "front-desk" : "channel",
          payload: { status: booking!.status, roomId: room.id },
        })

        return booking!.id
      })

      return this.getById(bookingId)
    } catch (error) {
      const wrappedError = error as {
        code?: string
        constraint?: string
        constraint_name?: string
        cause?: {
          code?: string
          constraint?: string
          constraint_name?: string
  }
}

      const pgError = wrappedError.cause ?? wrappedError

      if (
        pgError.code === "23P01" &&
        (pgError.constraint === "bookings_no_overlap" ||
          pgError.constraint_name === "bookings_no_overlap")
      ) {
        throw new DomainError(
          "room_unavailable",
          "This room has already been booked for those dates",
          409,
        )
      }

      throw error
    }
  }

  async list(filters: { from?: string; to?: string; status?: string }) {
    const where = []
    if (filters.status) where.push(eq(bookings.status, filters.status))
    if (filters.from && filters.to) {
      where.push(
        sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)')
            && daterange(${filters.from}, ${filters.to}, '[)')`,
      )
    }

    const rows = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(bookings.checkIn))
      .limit(500)

    return rows.map((r) => ({ ...r.booking, guestName: r.guestName, roomNumber: r.roomNumber, roomTypeCode: r.roomTypeCode, channelCode: r.channelCode }))
  }

  async getById(id: string) {
    const [row] = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(eq(bookings.id, id))

    if (!row) throw new DomainError("not_found", "Booking not found", 404)
    return {
      ...row.booking,
      guestName: row.guestName,
      roomNumber: row.roomNumber,
      roomTypeCode: row.roomTypeCode,
      channelCode: row.channelCode,
    }
  }

  /** Naive: fetch candidates, filter in memory with the (buggy) domain overlaps(). */
  private async findFreeRoom(
    propertyId: number,
    roomTypeId: number,
    checkIn: string,
    checkOut: string,
  ) {
    const candidates = await this.db
      .select()
      .from(rooms)
      .where(
        and(
          eq(rooms.propertyId, propertyId),
          eq(rooms.roomTypeId, roomTypeId),
          eq(rooms.status, "in_service"),
        ),
      )
    if (candidates.length === 0) return null

    const ids = candidates.map((c) => c.id)
    const [stays, blocks] = await Promise.all([
      this.db
        .select({ roomId: bookings.roomId, checkIn: bookings.checkIn, checkOut: bookings.checkOut })
        .from(bookings)
        .where(and(inArray(bookings.roomId, ids), inArray(bookings.status, occupyingStatuses))),
      this.db
        .select({ roomId: roomBlocks.roomId, startsOn: roomBlocks.startsOn, endsOn: roomBlocks.endsOn })
        .from(roomBlocks)
        .where(inArray(roomBlocks.roomId, ids)),
    ])

    const wanted = { from: checkIn, to: checkOut }
    return (
      candidates.find((room) => {
        const clash =
          stays.some((s) => s.roomId === room.id && overlaps(wanted, { from: s.checkIn, to: s.checkOut })) ||
          blocks.some((b) => b.roomId === room.id && overlaps(wanted, { from: b.startsOn, to: b.endsOn }))
        return !clash
      }) ?? null
    )
  }

  private async property() {
    const [row] = await this.db.select().from(properties).limit(1)
    if (!row) throw new DomainError("property_missing", "No property configured", 500)
    return row
  }

  private async channel(code: string) {
    const [row] = await this.db.select().from(channels).where(eq(channels.code, code))
    return row ?? null
  }

  /** Exposed for the future state-machine work; unused by the base UI for now. */
  async eventsFor(bookingId: string) {
  return this.db
    .select()
    .from(bookingEvents)
    .where(eq(bookingEvents.bookingId, bookingId))
    .orderBy(bookingEvents.createdAt)
}
    
  
  async transition(
    id: string,
    action: BookingAction,
    reason?: string,
  ) {
    const targetStatus: Record<BookingAction, BookingStatus> = {
      confirm: "confirmed",
      cancel: "cancelled",
      "check-in": "checked_in",
      "check-out": "checked_out",
      "no-show": "no_show",
    }

    const result = await this.db.transaction(async (tx) => {
      const [booking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, id))
        .for("update")

      if (!booking) {
        throw new DomainError("not_found", "Booking not found", 404)
      }

      // An expired hold must be released before returning the conflict.
      if (
        action === "confirm" &&
        booking.status === "hold" &&
        booking.holdExpiresAt &&
        booking.holdExpiresAt <= new Date()
      ) {
        await tx
          .update(bookings)
          .set({
            status: "cancelled",
            version: sql`${bookings.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(bookings.id, id))

        await tx.insert(bookingEvents).values({
          bookingId: id,
          propertyId: booking.propertyId,
          type: "cancelled",
          actor: "front-desk",
          payload: { reason: "hold_expired" },
        })

        return { expired: true as const }
      }

      const nextStatus = targetStatus[action]
      const currentStatus = booking.status as BookingStatus

      if (!canTransition(currentStatus, nextStatus)) {
        throw new DomainError(
          "invalid_transition",
          `Cannot transition booking from '${currentStatus}' to '${nextStatus}'`,
          409,
          {
            currentStatus,
            requestedStatus: nextStatus,
            allowedTransitions: allowedTransitions[currentStatus],
          },
        )
      }

      await tx
        .update(bookings)
        .set({
          status: nextStatus,
          version: sql`${bookings.version} + 1`,
          updatedAt: new Date(),
          ...(action === "confirm" ? { holdExpiresAt: null } : {}),
        })
        .where(eq(bookings.id, id))

      await tx.insert(bookingEvents).values({
        bookingId: id,
        propertyId: booking.propertyId,
        type: nextStatus === "confirmed" ? "confirmed" : nextStatus,
        actor: "front-desk",
        payload: { from: currentStatus, to: nextStatus, reason: reason ?? null },
      })

      return { expired: false as const }
    })

    if (result.expired) {
      throw new DomainError(
        "hold_expired",
        "This booking hold has expired",
        409,
      )
    }

    return this.getById(id)
  }
  async createRoomBlock(input: {
  roomId: number
  startsOn: string
  endsOn: string
  reason: string
}) {
  if (
    !Number.isInteger(input.roomId) ||
    input.roomId <= 0 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.startsOn) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.endsOn) ||
    input.startsOn >= input.endsOn ||
    !input.reason.trim()
  ) {
    throw new DomainError(
      "validation_error",
      "Invalid room block details",
      422,
    )
  }

  return this.db.transaction(async (tx) => {
    const [room] = await tx
      .select()
      .from(rooms)
      .where(eq(rooms.id, input.roomId))
      .for("update")

    if (!room) {
      throw new DomainError("room_not_found", "Room not found", 404)
    }

    const [bookingConflict] = await tx
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.roomId, input.roomId),
          inArray(bookings.status, occupyingStatuses),
          sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)')
            && daterange(${input.startsOn}::date, ${input.endsOn}::date, '[)')`,
        ),
      )
      .limit(1)

    if (bookingConflict) {
      throw new DomainError(
        "room_unavailable",
        "Room has an existing booking during these dates",
        409,
      )
    }

    const [blockConflict] = await tx
      .select()
      .from(roomBlocks)
      .where(
        and(
          eq(roomBlocks.roomId, input.roomId),
          sql`daterange(${roomBlocks.startsOn}, ${roomBlocks.endsOn}, '[)')
            && daterange(${input.startsOn}::date, ${input.endsOn}::date, '[)')`,
        ),
      )
      .limit(1)

    if (blockConflict) {
      throw new DomainError(
        "room_block_conflict",
        "Room is already blocked during these dates",
        409,
      )
    }

    const [created] = await tx
      .insert(roomBlocks)
      .values({
        roomId: input.roomId,
        startsOn: input.startsOn,
        endsOn: input.endsOn,
        reason: input.reason.trim(),
        createdBy: "front-desk",
      })
      .returning()

    return created
  })
}
}

