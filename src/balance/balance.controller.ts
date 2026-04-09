import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { BalanceService } from './balance.service';
import { BatchSyncDto } from './dto/batch-sync.dto';
import { LeaveType } from '../common/enums/leave-type.enum';

@Controller('balances')
export class BalanceController {
  constructor(private readonly balanceService: BalanceService) {}

  /**
   * GET /balances/:employeeId/:locationId
   * Returns all leave-type balances for an employee at a location.
   */
  @Get(':employeeId/:locationId')
  getBalances(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
    @Query('leaveType') leaveType?: LeaveType,
  ) {
    return this.balanceService.getBalance(employeeId, locationId, leaveType);
  }

  /**
   * POST /balances/:employeeId/:locationId/:leaveType/sync
   * Trigger an on-demand real-time sync from HCM for a specific balance.
   */
  @Post(':employeeId/:locationId/:leaveType/sync')
  @HttpCode(HttpStatus.OK)
  syncBalance(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
    @Param('leaveType') leaveType: LeaveType,
  ) {
    return this.balanceService.syncFromHcm(employeeId, locationId, leaveType);
  }

  /**
   * POST /balances/batch-sync
   * Webhook endpoint: HCM pushes the full corpus of balances here.
   * Detects conflicts with pending requests and flags them for review.
   */
  @Post('batch-sync')
  @HttpCode(HttpStatus.OK)
  batchSync(@Body() dto: BatchSyncDto) {
    return this.balanceService.processBatchSync(dto);
  }
}
