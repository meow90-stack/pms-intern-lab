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
