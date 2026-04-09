import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { RequestService } from './request.service';
import { CreateTimeOffRequestDto } from './dto/create-time-off-request.dto';
import { ApproveRejectRequestDto } from './dto/update-request.dto';
import { RequestStatus } from '../common/enums/request-status.enum';

@Controller('time-off-requests')
export class RequestController {
  constructor(private readonly requestService: RequestService) {}

  /**
   * POST /time-off-requests
   * Employee submits a new time-off request.
   */
  @Post()
  createRequest(@Body() dto: CreateTimeOffRequestDto) {
    return this.requestService.createRequest(dto);
  }

  /**
   * GET /time-off-requests
   * List requests, optionally filtered by employeeId, locationId, status.
   */
  @Get()
  getRequests(
    @Query('employeeId') employeeId?: string,
    @Query('locationId') locationId?: string,
    @Query('status') status?: RequestStatus,
  ) {
    return this.requestService.getRequests({ employeeId, locationId, status });
  }

  /**
   * GET /time-off-requests/:id
   * Get a specific request.
   */
  @Get(':id')
  getRequest(@Param('id') id: string) {
    return this.requestService.getRequest(id);
  }

  /**
   * PATCH /time-off-requests/:id/approve
   * Manager approves a PENDING request.
   */
  @Patch(':id/approve')
  @HttpCode(HttpStatus.OK)
  approveRequest(
    @Param('id') id: string,
    @Body() dto: ApproveRejectRequestDto,
  ) {
    return this.requestService.approveRequest(id, dto);
  }

  /**
   * PATCH /time-off-requests/:id/reject
   * Manager rejects a PENDING request.
   */
  @Patch(':id/reject')
  @HttpCode(HttpStatus.OK)
  rejectRequest(
    @Param('id') id: string,
    @Body() dto: ApproveRejectRequestDto,
  ) {
    return this.requestService.rejectRequest(id, dto);
  }

  /**
   * PATCH /time-off-requests/:id/cancel
   * Employee cancels a PENDING or APPROVED request.
   */
  @Patch(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancelRequest(@Param('id') id: string) {
    return this.requestService.cancelRequest(id);
  }
}
