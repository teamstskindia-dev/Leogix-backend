import { Body, Controller, Get, Headers, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiProperty } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { BillingService } from './billing.service.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '../auth/authenticated-request.js';

export class VerifyCheckoutDto {
  @ApiProperty({ example: 'order_DBJOWzybf0sJbb', description: 'Razorpay order ID' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  orderId!: string;

  @ApiProperty({ example: 'pay_29QQoUBi66xm2f', description: 'Razorpay payment ID' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  paymentId!: string;

  @ApiProperty({ example: '9ef5262a4d73214b93fb989e21...signature', description: 'Razorpay HMAC signature' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  signature!: string;
}

@ApiTags('Billing')
@Controller('billing')
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  // Public: the pricing screen (also shown to guests)
  @ApiOperation({ summary: 'Get available pricing and subscription plans' })
  @Get('plans')
  plans() {
    return this.billing.plans();
  }

  @ApiOperation({ summary: 'Create Razorpay checkout order for current user' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Post('checkout')
  @HttpCode(200)
  async checkout(@Req() req: AuthenticatedRequest) {
    return await this.billing.createOrder(req.user!);
  }

  @ApiOperation({ summary: 'Verify Razorpay checkout payment signature' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Post('verify')
  @HttpCode(200)
  async verify(@Req() req: AuthenticatedRequest, @Body() dto: VerifyCheckoutDto) {
    return await this.billing.verifyCheckout(req.user!, dto.orderId, dto.paymentId, dto.signature);
  }

  // Called by Razorpay (Dashboard → Webhooks: payment.captured / order.paid)
  @ApiOperation({ summary: 'Razorpay webhook listener' })
  @SkipThrottle()
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() req: RawBodyRequest<Request>, @Headers('x-razorpay-signature') signature?: string) {
    return await this.billing.handleWebhook(req.rawBody, signature);
  }
}
