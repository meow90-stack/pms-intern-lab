import { Body, Controller, Get, Inject, Param, Post, Query } from "@nestjs/common"
import {
  availabilityQuery,
  createBookingInput,
  listBookingsQuery,
  bookingAction,
  transitionInput,
  MAX_BOOKING_HORIZON_DAYS,
} from "@pms/contracts"
import { DomainError } from "../common/domain-error"
import { AvailabilityService } from "./availability.service"
import { BookingService } from "./booking.service"
import { addDays, todayIn } from "@pms/domain"

@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService) private readonly bookings: BookingService,
    @Inject(AvailabilityService) private readonly availability: AvailabilityService,
  ) {}

    /**
   * Validate booking dates before creating a booking.
   * Invalid dates are rejected with HTTP 422.
   */
    @Post("bookings")
  async create(@Body() body: unknown) {
    const input = createBookingInput.parse(body)

    const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")
    const lastAllowedDate = addDays(today, MAX_BOOKING_HORIZON_DAYS)

    const errors: { path: string; message: string }[] = []

    if (input.checkIn < today) {
      errors.push({
        path: "checkIn",
        message: "Check-in date cannot be in the past",
      })
    }

    if (input.checkIn > lastAllowedDate) {
      errors.push({
        path: "checkIn",
        message: `Check-in cannot be more than ${MAX_BOOKING_HORIZON_DAYS} days ahead`,
      })
    }

    if (errors.length > 0) {
      throw new DomainError(
        "validation_error",
        "Request failed validation",
        422,
        errors,
      )
    }

    return this.bookings.createBooking(input)
  }

  /** Seeded gap (#11–#13): front-desk actions are not implemented. */
  @Post("bookings/:id/:action")
async action(
  @Param("id") id: string,
  @Param("action") action: string,
  @Body() body: unknown,
) {
  const parsedAction = bookingAction.parse(action)
  const input = transitionInput.parse(body ?? {})

  return this.bookings.transition(id, parsedAction, input.reason)
}

  /** Seeded gap (#15): maintenance blocks cannot be created through the API. */
  @Post("room-blocks")
async createBlock(@Body() body: unknown) {
  if (!body || typeof body !== "object") {
    throw new DomainError("validation_error", "Invalid room block details", 422)
  }

  const input = body as {
    roomId?: number
    startsOn?: string
    endsOn?: string
    reason?: string
  }

  if (
    typeof input.roomId !== "number" ||
    typeof input.startsOn !== "string" ||
    typeof input.endsOn !== "string" ||
    typeof input.reason !== "string"
  ) {
    throw new DomainError("validation_error", "Invalid room block details", 422)
  }

  return this.bookings.createRoomBlock({
    roomId: input.roomId,
    startsOn: input.startsOn,
    endsOn: input.endsOn,
    reason: input.reason,
  })
}

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(listBookingsQuery.parse(query))
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)
    return this.availability.forRange(q.roomTypeId, q.from, q.to)
  }
}
