import { Module } from "@nestjs/common"
import { BookingsModule } from "../bookings/bookings.module"
import { ChannelController } from "./channel.controller"

@Module({
  imports: [BookingsModule],
  controllers: [ChannelController],
})
export class ChannelModule {}