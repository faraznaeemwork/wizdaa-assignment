import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { TimeOffRequest } from './entities/time-off-request.entity';
import { BalanceService } from '../balance/balance.service';
import { HcmService } from '../hcm/hcm.service';
import { CreateTimeOffRequestDto } from './dto/create-time-off-request.dto';
import { ApproveRejectRequestDto } from './dto/update-request.dto';
import { RequestStatus } from '../common/enums/request-status.enum';
import { LeaveType } from '../common/enums/leave-type.enum';

@Injectable()
export class RequestService {
  private readonly logger = new Logger(RequestService.name);

  constructor(
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    private readonly balanceService: BalanceService,
    private readonly hcmService: HcmService,
    private readonly dataSource: DataSource,
  ) {}

  // ---------------------------------------------------------------------------
  // Create
  // ---------------------------------------------------------------------------

  /**
   * Create a new time-off request.
   *
   * Flow:
   *   1. Validate input dates.
   *   2. Ensure we have a local balance record (sync from HCM if first time).
   *   3. Defensive check: local availableDays >= daysRequested.
   *   4. Verify against HCM real-time API (detects external updates to balance).
   *      If HCM says less than local → re-sync local record, re-validate.
   *   5. Begin transaction:
   *      a. Reserve pendingDays (optimistic lock prevents double-booking).
   *      b. Persist the request.
   *   6. Return created request.
   */
  async createRequest(dto: CreateTimeOffRequestDto): Promise<TimeOffRequest> {
    this.validateDates(dto.startDate, dto.endDate);

    const { employeeId, locationId, leaveType, daysRequested } = dto;

    if (daysRequested <= 0) {
      throw new BadRequestException(
        `daysRequested must be greater than 0. Received: ${daysRequested}`,
      );
    }

    // Step 2-3: Ensure local balance exists, perform local check
    let localBalance = await this.balanceService.getOrSyncBalance(
      employeeId,
      locationId,
      leaveType,
    );

    if (localBalance.availableDays < daysRequested) {
      throw new BadRequestException(
        `Insufficient balance. Available: ${localBalance.availableDays} days, requested: ${daysRequested} days.`,
      );
    }

    // Step 4: Verify with HCM real-time API (defensive — HCM may have changed)
    try {
      const hcmBalance = await this.hcmService.getBalance(
        employeeId,
        locationId,
        leaveType,
      );

      // If HCM has a lower total than our local record, re-sync and re-check
      if (hcmBalance.totalDays < localBalance.totalDays || hcmBalance.usedDays > localBalance.usedDays) {
        this.logger.warn(
          `HCM balance drift detected for ${employeeId}. Syncing local record.`,
        );
        localBalance = await this.balanceService.syncFromHcm(
          employeeId,
          locationId,
          leaveType,
        );

        if (localBalance.availableDays < daysRequested) {
          throw new BadRequestException(
            `Insufficient balance after HCM sync. Available: ${localBalance.availableDays} days, requested: ${daysRequested} days.`,
          );
        }
      }
    } catch (err) {
      // If HCM is unreachable, fall back to local balance (degraded mode).
      // The local check already passed — proceed with reservation.
      if (err instanceof BadRequestException) throw err;
      this.logger.warn(
        `HCM unavailable during request creation (${err.message}). Using local balance.`,
      );
    }

    // Step 5: Transaction — reserve pending days + create request atomically
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      await this.balanceService.reservePendingDays(
        employeeId,
        locationId,
        leaveType,
        daysRequested,
        queryRunner,
      );

      const request = queryRunner.manager.create(TimeOffRequest, {
        employeeId,
        locationId,
        leaveType,
        startDate: dto.startDate,
        endDate: dto.endDate,
        daysRequested,
        status: RequestStatus.PENDING,
        employeeNote: dto.employeeNote,
      });

      const saved = await queryRunner.manager.save(TimeOffRequest, request);
      await queryRunner.commitTransaction();

      this.logger.log(
        `Created request ${saved.id} for ${employeeId}: ${daysRequested} ${leaveType} days`,
      );
      return saved;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ---------------------------------------------------------------------------
  // Read
  // ---------------------------------------------------------------------------

  async getRequests(filters: {
    employeeId?: string;
    locationId?: string;
    status?: RequestStatus;
  }): Promise<TimeOffRequest[]> {
    const where: any = {};
    if (filters.employeeId) where.employeeId = filters.employeeId;
    if (filters.locationId) where.locationId = filters.locationId;
    if (filters.status) where.status = filters.status;
    return this.requestRepo.find({ where, order: { createdAt: 'DESC' } });
  }

  async getRequest(id: string): Promise<TimeOffRequest> {
    const request = await this.requestRepo.findOne({ where: { id } });
    if (!request) {
      throw new NotFoundException(`Time-off request ${id} not found`);
    }
    return request;
  }

  // ---------------------------------------------------------------------------
  // Approve
  // ---------------------------------------------------------------------------

  /**
   * Manager approves a PENDING request.
   *
   * Flow:
   *   1. Load request, assert PENDING.
   *   2. Reload balance, assert still sufficient (HCM may have changed).
   *   3. Submit to HCM real-time API (deducts from HCM).
   *      If HCM rejects (insufficient balance):
   *        - Sync local balance from HCM.
   *        - Auto-reject request with manager note.
   *   4. Transaction: commit pendingDays → usedDays, mark APPROVED.
   */
  async approveRequest(
    id: string,
    dto: ApproveRejectRequestDto,
  ): Promise<TimeOffRequest> {
    const request = await this.getRequest(id);
    this.assertStatus(request, RequestStatus.PENDING);

    // Re-check local balance before submitting to HCM
    const localBalance = await this.balanceService.getOrSyncBalance(
      request.employeeId,
      request.locationId,
      request.leaveType,
    );

    if (localBalance.availableDays < request.daysRequested) {
      // Balance no longer sufficient — auto-reject
      return this.autoReject(
        request,
        `Auto-rejected on approval: insufficient balance. Available: ${localBalance.availableDays}, required: ${request.daysRequested}`,
      );
    }

    // Submit to HCM
    let hcmRequestId: string;
    try {
      const hcmResponse = await this.hcmService.submitTimeOff({
        employeeId: request.employeeId,
        locationId: request.locationId,
        leaveType: request.leaveType,
        startDate: request.startDate,
        endDate: request.endDate,
        daysRequested: request.daysRequested,
        note: request.employeeNote,
      });
      hcmRequestId = hcmResponse.hcmRequestId;
    } catch (err) {
      if (err instanceof BadRequestException) {
        // HCM rejected (e.g., truly insufficient balance on HCM side)
        this.logger.warn(`HCM rejected approval for request ${id}: ${err.message}`);

        // Sync local balance so it reflects reality
        await this.balanceService.syncFromHcm(
          request.employeeId,
          request.locationId,
          request.leaveType,
        );

        return this.autoReject(
          request,
          `Auto-rejected: HCM rejected submission. ${err.message}`,
        );
      }
      // HCM unavailable — do not approve if we can't confirm with HCM
      throw err;
    }

    // Transaction: commit balance + update request
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      await this.balanceService.commitToUsed(
        request.employeeId,
        request.locationId,
        request.leaveType,
        request.daysRequested,
        queryRunner,
      );

      request.status = RequestStatus.APPROVED;
      request.managerNote = dto.managerNote ?? null;
      request.hcmRequestId = hcmRequestId;
      request.hcmConfirmed = true;
      request.requiresReview = false;

      const saved = await queryRunner.manager.save(TimeOffRequest, request);
      await queryRunner.commitTransaction();

      this.logger.log(`Approved request ${id}, HCM ref: ${hcmRequestId}`);
      return saved;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ---------------------------------------------------------------------------
  // Reject
  // ---------------------------------------------------------------------------

  async rejectRequest(
    id: string,
    dto: ApproveRejectRequestDto,
  ): Promise<TimeOffRequest> {
    const request = await this.getRequest(id);
    this.assertStatus(request, RequestStatus.PENDING);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      await this.balanceService.releasePendingDays(
        request.employeeId,
        request.locationId,
        request.leaveType,
        request.daysRequested,
        queryRunner,
      );

      request.status = RequestStatus.REJECTED;
      request.managerNote = dto.managerNote ?? null;

      const saved = await queryRunner.manager.save(TimeOffRequest, request);
      await queryRunner.commitTransaction();

      this.logger.log(`Rejected request ${id}`);
      return saved;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ---------------------------------------------------------------------------
  // Cancel
  // ---------------------------------------------------------------------------

  /**
   * Employee cancels their own request.
   *
   * - PENDING → release pendingDays, mark CANCELLED
   * - APPROVED → call HCM to cancel, restore usedDays, mark CANCELLED
   */
  async cancelRequest(id: string): Promise<TimeOffRequest> {
    const request = await this.getRequest(id);

    if (
      request.status !== RequestStatus.PENDING &&
      request.status !== RequestStatus.APPROVED
    ) {
      throw new BadRequestException(
        `Cannot cancel a request in ${request.status} status.`,
      );
    }

    if (request.status === RequestStatus.APPROVED && request.hcmRequestId) {
      // Cancel in HCM first (restores HCM balance)
      try {
        await this.hcmService.cancelTimeOff(request.hcmRequestId);
      } catch (err) {
        this.logger.error(
          `HCM cancel failed for ${request.hcmRequestId}: ${err.message}`,
        );
        throw err;
      }
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      if (request.status === RequestStatus.PENDING) {
        await this.balanceService.releasePendingDays(
          request.employeeId,
          request.locationId,
          request.leaveType,
          request.daysRequested,
          queryRunner,
        );
      } else {
        // APPROVED: restore from used days
        await this.balanceService.restoreFromUsed(
          request.employeeId,
          request.locationId,
          request.leaveType,
          request.daysRequested,
          queryRunner,
        );
      }

      request.status = RequestStatus.CANCELLED;
      const saved = await queryRunner.manager.save(TimeOffRequest, request);
      await queryRunner.commitTransaction();

      this.logger.log(`Cancelled request ${id}`);
      return saved;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private validateDates(startDate: string, endDate: string) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new BadRequestException('Invalid date format. Use YYYY-MM-DD.');
    }
    if (start > end) {
      throw new BadRequestException('startDate must be on or before endDate.');
    }
  }

  private assertStatus(request: TimeOffRequest, expected: RequestStatus) {
    if (request.status !== expected) {
      throw new BadRequestException(
        `Request is ${request.status}. Expected ${expected}.`,
      );
    }
  }

  private async autoReject(
    request: TimeOffRequest,
    reason: string,
  ): Promise<TimeOffRequest> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      await this.balanceService.releasePendingDays(
        request.employeeId,
        request.locationId,
        request.leaveType,
        request.daysRequested,
        queryRunner,
      );

      request.status = RequestStatus.REJECTED;
      request.managerNote = reason;

      const saved = await queryRunner.manager.save(TimeOffRequest, request);
      await queryRunner.commitTransaction();
      return saved;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }
}
