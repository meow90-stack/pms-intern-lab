import { Body, Controller, Headers, Param, Post } from "@nestjs/common"
import { DomainError } from "../common/domain-error"

@Controller("webhooks")
export class ChannelController {
  @Post("channel/:code")
  async inbound(
    @Param("code") code: string,
    @Body() body: unknown,
    @Headers() headers: Record<string, string>,
  ) {
    throw new DomainError(
      "not_implemented",
      `Webhook for ${code} is not implemented`,
      501,
    )
  }
}
