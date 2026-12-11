import { Body, Controller, Get, Inject, Param, Post, Query } from "@nestjs/common"
import {
  availabilityQuery,
  createBookingInput,
  listBookingsQuery,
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
  async action(@Param("id") _id: string, @Param("action") action: string) {
    throw new DomainError("not_implemented", `Booking action '${action}' is not implemented yet`, 501)
  }

  /** Seeded gap (#15): maintenance blocks cannot be created through the API. */
  @Post("room-blocks")
  async createBlock(@Body() _body: unknown) {
    throw new DomainError("not_implemented", "Room blocks are not implemented yet", 501)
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
