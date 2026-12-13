import "reflect-metadata"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { NestFactory } from "@nestjs/core"
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify"
import { createDatabase } from "@pms/db"
import { addDays, todayIn } from "@pms/domain"

/**
 * Example integration tests. They boot the Nest app in-process and call it with
 * `app.inject()`, so there is no port and no sleep. If Postgres is not running
 * the whole suite skips instead of failing.
 *
 * Run `pnpm bootstrap` first so the database is migrated and seeded.
 */

const url = process.env.DATABASE_URL ?? "postgres://pms:pms@localhost:5433/pms"

const dbUp = await (async () => {
  try {
    const { client } = createDatabase(url, { max: 1 })
    await client`select 1`
    await client.end()
    return true
  } catch {
    return false
  }
})()

let app: NestFastifyApplication

beforeAll(async () => {
  if (!dbUp) return
  process.env.DATABASE_URL = url
  const { AppModule } = await import("../src/app.module")
  const { DomainExceptionFilter } = await import("../src/common/domain-exception.filter")
  app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), {
    logger: false,
  })
  app.useGlobalFilters(new DomainExceptionFilter())
  await app.init()
  await app.getHttpAdapter().getInstance().ready()
})

afterAll(async () => {
  if (app) await app.close()
})


describe.skipIf(!dbUp)("api smoke", () => {
  it("reports database health", async () => {
    const res = await app.inject({ method: "GET", url: "/health" })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).db).toBe("up")
  })

  it("serves inventory and per-night availability", async () => {
    const rooms = await app.inject({ method: "GET", url: "/api/rooms" })
    expect(rooms.statusCode).toBe(200)

    const inventory = JSON.parse(rooms.body)
    expect(inventory.roomTypes.length).toBeGreaterThan(0)
    expect(inventory.rooms.length).toBeGreaterThan(0)

    const typeId = inventory.roomTypes[0].id
    const availability = await app.inject({
      method: "GET",
      url: `/api/availability?roomTypeId=${typeId}&from=2026-01-01&to=2026-01-04`,
    })
    expect(availability.statusCode).toBe(200)

    const days = JSON.parse(availability.body)
    expect(days).toHaveLength(3)
    expect(days[0]).toMatchObject({ date: "2026-01-01" })
    expect(typeof days[0].available).toBe("number")
  })
   
  it("handles two simultaneous bookings without double booking", async () => {
    const { client } = createDatabase(url, { max: 1 })

    const originalRooms = await client`
      SELECT id, status FROM rooms WHERE room_type_id = 3
    `

    const room301 = originalRooms.find(
      (room: { id: number; status: string }) =>
        room.status === "in_service",
    )

    if (!room301) {
      await client.end()
      throw new Error("No available Suite room found for concurrency test")
    }

    const testRunId = Date.now()
    const firstEmail = `concurrent1-${testRunId}@example.com`
    const secondEmail = `concurrent2-${testRunId}@example.com`

    try {
      await client`
        UPDATE rooms
        SET status = 'out_of_order'
        WHERE room_type_id = 3 AND id != ${room301.id}
      `

      const checkIn = addDays(todayIn("Asia/Kolkata"), 40)
      const checkOut = addDays(checkIn, 2)

      const booking = (name: string, email: string) => ({
        roomTypeId: 3,
        checkIn,
        checkOut,
        source: "reservation",
        guest: { name, email },
      })

      const [first, second] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/bookings",
          payload: booking("Concurrent Guest 1", firstEmail),
        }),
        app.inject({
          method: "POST",
          url: "/api/bookings",
          payload: booking("Concurrent Guest 2", secondEmail),
        }),
      ])
      

      expect([first.statusCode, second.statusCode].sort()).toEqual([201, 409])

      const conflictResponse =
        first.statusCode === 409 ? first : second

      expect(JSON.parse(conflictResponse.body).error).toBe("room_unavailable")

      const bookingCount = await client`
        SELECT count(*)::int AS count FROM bookings
        WHERE room_id = ${room301.id}
          AND check_in = ${checkIn}
          AND check_out = ${checkOut}
      `

      expect(bookingCount[0].count).toBe(1)
    } finally {
      try {
        await client`
          DELETE FROM booking_events
          WHERE booking_id IN (
            SELECT b.id
            FROM bookings b
            JOIN guests g ON g.id = b.guest_id
            WHERE g.email IN (${firstEmail}, ${secondEmail})
          )
        `

        await client`
          DELETE FROM bookings
          WHERE guest_id IN (
            SELECT id FROM guests
            WHERE email IN (${firstEmail}, ${secondEmail})
          )
        `

        await client`
          DELETE FROM guests
          WHERE email IN (${firstEmail}, ${secondEmail})
        `
      } finally {
        for (const room of originalRooms) {
          await client`
            UPDATE rooms SET status = ${room.status}
            WHERE id = ${room.id}
          `
        }

        await client.end()
      }
    }
  })


  describe("booking date validation", () => {
    const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")

    const booking = (checkIn: string, checkOut: string) => ({
      roomTypeId: 1,
      checkIn,
      checkOut,
      source: "reservation",
      guest: {
        name: "Test Guest",
        email: "test@example.com",
      },
    })

    async function createBooking(payload: unknown) {
      return app.inject({
        method: "POST",
        url: "/api/bookings",
        payload,
      })
    }

    it("rejects checkout before check-in", async () => {
      const res = await createBooking(
        booking(addDays(today, 5), addDays(today, 3)),
      )
      expect(res.statusCode).toBe(422)
    })

    it("rejects zero-night stays", async () => {
      const res = await createBooking(
        booking(addDays(today, 2), addDays(today, 2)),
      )
      expect(res.statusCode).toBe(422)
    })

    it("rejects past check-in dates", async () => {
      const res = await createBooking(booking(addDays(today, -1), today))
      expect(res.statusCode).toBe(422)
    })

    it("rejects stays longer than 30 nights", async () => {
      const checkIn = addDays(today, 2)
      const res = await createBooking(
        booking(checkIn, addDays(checkIn, 31)),
      )
      expect(res.statusCode).toBe(422)
    })

    it("rejects bookings beyond the 365-day horizon", async () => {
      const checkIn = addDays(today, 366)
      const res = await createBooking(
        booking(checkIn, addDays(checkIn, 2)),
      )
      expect(res.statusCode).toBe(422)
    })

    it("rejects impossible calendar dates", async () => {
      const res = await createBooking(
        booking("2026-02-30", "2026-03-02"),
      )
      expect(res.statusCode).toBe(422)
    })
  })
})
