# Booking Reliability — Design Notes

## 1. Why is SELECT FOR UPDATE not enough when choosing a free room?

SELECT FOR UPDATE locks rows that already exist. When multiple requests look for an available room, they may both observe the same availability before either request inserts a booking.

Locking an existing booking row is not enough to protect an empty date range because there may be no conflicting booking row to lock.

The database exclusion constraint is the final protection. It prevents overlapping bookings for the same room, even when requests run concurrently. The application catches the resulting constraint violation and returns a 409 Conflict instead of a 500 error.

## 2. What happens if the application crashes between inserting a booking and inserting its booking_events row?

Both inserts must happen inside the same database transaction.

If the application crashes before the transaction commits, the database rolls back both inserts. If the transaction commits successfully, both records are persisted.

This prevents a booking from being created without its corresponding event record.

## 3. How can a stale hold be released without a cron job?

Use lazy expiration.

Whenever a request attempts to confirm a hold or check room availability, the application checks whether the hold's expiration time has passed.

If it has expired, the application updates the hold's status and records the corresponding booking event inside a transaction. The room can then become available again.

A background job can also be used, but correctness should not depend on a cron job running on time.

## 4. If the service checks availability, why is the exclusion constraint still necessary?

The service-level availability check improves the user experience by detecting conflicts early and returning a meaningful response.

However, two concurrent requests can both pass that check before either inserts its booking. This is a race condition.

The database exclusion constraint protects the data at the point of insertion. It is the final guarantee that two occupying bookings cannot overlap for the same room.

The service check and database constraint therefore work together: the service handles normal validation, while the database guarantees consistency under concurrency.
