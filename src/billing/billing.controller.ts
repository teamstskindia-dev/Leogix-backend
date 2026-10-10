import { Body, Controller, Get, Headers, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { BillingService } from './billing.service.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '../auth/authenticated-request.js';

export class VerifyCheckoutDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  orderId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  paymentId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  signature!: string;
}

@Controller('billing')
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  // Public: the pricing screen (also shown to guests)
  @Get('plans')
  plans() {
    return this.billing.plans();
  }

  @UseGuards(JwtAuthGuard)
  @Post('checkout')
  @HttpCode(200)
  async checkout(@Req() req: AuthenticatedRequest) {
    return await this.billing.createOrder(req.user!);
  }

  @UseGuards(JwtAuthGuard)
  @Post('verify')
  @HttpCode(200)
  async verify(@Req() req: AuthenticatedRequest, @Body() dto: VerifyCheckoutDto) {
    return await this.billing.verifyCheckout(req.user!, dto.orderId, dto.paymentId, dto.signature);
  }

  // Called by Razorpay (Dashboard → Webhooks: payment.captured / order.paid)
  @SkipThrottle()
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-razorpay-signature') signature?: string) {
    return await this.billing.handleWebhook(req.rawBody, signature);
  }
}
