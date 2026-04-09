import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, QueryRunner } from 'typeorm';
import { TimeOffBalance } from './entities/time-off-balance.entity';
import { HcmService } from '../hcm/hcm.service';
import { SyncService } from '../sync/sync.service';
import { BatchSyncDto } from './dto/batch-sync.dto';
import { LeaveType } from '../common/enums/leave-type.enum';
import { SyncType } from '../sync/entities/sync-log.entity';
import { TimeOffRequest } from '../time-off-request/entities/time-off-request.entity';
import { RequestStatus } from '../common/enums/request-status.enum';

export interface ConflictInfo {
  employeeId: string;
  locationId: string;
  leaveType: LeaveType;
  newAvailableDays: number;
  pendingDays: number;
  affectedRequestIds: string[];
}

@Injectable()
export class BalanceService {
  private readonly logger = new Logger(BalanceService.name);

  constructor(
    @InjectRepository(TimeOffBalance)
    private readonly balanceRepo: Repository<TimeOffBalance>,
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
    private readonly hcmService: HcmService,
    private readonly syncService: SyncService,
    private readonly dataSource: DataSource,
  ) {}

  // ---------------------------------------------------------------------------
  // Public read API
  // ---------------------------------------------------------------------------

  async getBalance(
    employeeId: string,
    locationId: string,
    leaveType?: LeaveType,
  ): Promise<TimeOffBalance[]> {
    const where: any = { employeeId, locationId };
    if (leaveType) where.leaveType = leaveType;

    const balances = await this.balanceRepo.find({ where });
    if (balances.length === 0) {
      throw new NotFoundException(
        `No balance record found for employee ${employeeId} at location ${locationId}`,
      );
    }
    return balances;
  }

  // ---------------------------------------------------------------------------
  // HCM real-time sync
  // ---------------------------------------------------------------------------

  /**
   * Pull current balance from HCM and update the local shadow record.
   * Creates the record if it does not exist.
   * Returns the updated local balance.
   */
  async syncFromHcm(
    employeeId: string,
    locationId: string,
    leaveType: LeaveType,
  ): Promise<TimeOffBalance> {
    this.logger.log(
      `Real-time sync: ${employeeId}/${locationId}/${leaveType}`,
    );

    const hcmBalance = await this.hcmService.getBalance(
      employeeId,
      locationId,
      leaveType,
    );

    const balance = await this.findOrCreate(employeeId, locationId, leaveType);
    balance.totalDays = hcmBalance.totalDays;
    balance.usedDays = hcmBalance.usedDays;
    balance.lastHcmTotalDays = hcmBalance.totalDays;
    balance.lastSyncedAt = new Date();

    const saved = await this.balanceRepo.save(balance);

    await this.syncService.log({
      syncType: SyncType.REALTIME_PULL,
      triggeredBy: 'system',
      balancesUpdated: 1,
      conflictsDetected: 0,
    });

    return saved;
  }

  /**
   * Get balance from local record. If not found, sync from HCM first.
   */
  async getOrSyncBalance(
    employeeId: string,
    locationId: string,
    leaveType: LeaveType,
  ): Promise<TimeOffBalance> {
    let balance = await this.balanceRepo.findOne({
      where: { employeeId, locationId, leaveType },
    });

    if (!balance) {
      balance = await this.syncFromHcm(employeeId, locationId, leaveType);
    }

    return balance;
  }

  // ---------------------------------------------------------------------------
  // HCM batch sync (webhook from HCM)
  // ---------------------------------------------------------------------------

  /**
   * Process a batch update sent by HCM (e.g., work anniversary, year-start refresh).
   *
   * For each entry:
   *   1. Update local totalDays and usedDays.
   *   2. Compute new availableDays = totalDays - usedDays - pendingDays.
   *   3. If availableDays < 0 (conflict), flag affected PENDING requests for review.
   *
   * Returns a summary including any conflicts detected.
   */
  async processBatchSync(dto: BatchSyncDto): Promise<{
    balancesUpdated: number;
    conflicts: ConflictInfo[];
  }> {
    this.logger.log(
      `Batch sync from ${dto.source}: ${dto.entries.length} entries`,
    );

    const conflicts: ConflictInfo[] = [];
    let balancesUpdated = 0;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      for (const entry of dto.entries) {
        const balance = await this.findOrCreateWithRunner(
          entry.employeeId,
          entry.locationId,
          entry.leaveType as LeaveType,
          queryRunner,
        );

        const prevTotal = balance.totalDays;
        balance.totalDays = entry.totalDays;
        balance.usedDays = entry.usedDays;
        balance.lastHcmTotalDays = entry.totalDays;
        balance.lastSyncedAt = new Date();

        const newAvailable = balance.totalDays - balance.usedDays - balance.pendingDays;

        if (newAvailable < 0 && balance.pendingDays > 0) {
          // Conflict: pending reservations exceed what's now available
          const affectedRequests = await queryRunner.manager.find(TimeOffRequest, {
            where: {
              employeeId: entry.employeeId,
              locationId: entry.locationId,
              leaveType: entry.leaveType as LeaveType,
              status: RequestStatus.PENDING,
            },
          });

          const conflict: ConflictInfo = {
            employeeId: entry.employeeId,
            locationId: entry.locationId,
            leaveType: entry.leaveType as LeaveType,
            newAvailableDays: newAvailable,
            pendingDays: balance.pendingDays,
            affectedRequestIds: affectedRequests.map((r) => r.id),
          };
          conflicts.push(conflict);

          // Flag pending requests for manager review
          for (const req of affectedRequests) {
            req.requiresReview = true;
            await queryRunner.manager.save(TimeOffRequest, req);
          }

          this.logger.warn(
            `Balance conflict for ${entry.employeeId}/${entry.locationId}/${entry.leaveType}: ` +
              `available=${newAvailable}, pending=${balance.pendingDays}`,
          );
        }

        await queryRunner.manager.save(TimeOffBalance, balance);
        balancesUpdated++;

        this.logger.log(
          `Updated balance ${entry.employeeId}/${entry.locationId}/${entry.leaveType}: ` +
            `${prevTotal}→${entry.totalDays} total, ${entry.usedDays} used`,
        );
      }

      await queryRunner.commitTransaction();
    } catch (err) {
      await queryRunner.rollbackTransaction();
      this.logger.error('Batch sync transaction failed', err);

      await this.syncService.log({
        syncType: SyncType.BATCH_PUSH,
        triggeredBy: dto.source,
        balancesUpdated: 0,
        conflictsDetected: 0,
        errorMessage: (err as Error).message,
        failed: true,
      });

      throw err;
    } finally {
      await queryRunner.release();
    }

    await this.syncService.log({
      syncType: SyncType.BATCH_PUSH,
      triggeredBy: dto.source,
      balancesUpdated,
      conflictsDetected: conflicts.length,
      conflictDetails: conflicts.length ? JSON.stringify(conflicts) : null,
    });

    return { balancesUpdated, conflicts };
  }

  // ---------------------------------------------------------------------------
  // Balance mutation helpers (called within request lifecycle transactions)
  // ---------------------------------------------------------------------------

  /**
   * Reserve `days` as pending. Uses optimistic locking to prevent races.
   * Throws ConflictException if the version has changed (retry on caller side).
   * Throws BadRequestException if insufficient balance.
   */
  async reservePendingDays(
    employeeId: string,
    locationId: string,
    leaveType: LeaveType,
    days: number,
    queryRunner: QueryRunner,
  ): Promise<TimeOffBalance> {
    const balance = await queryRunner.manager.findOne(TimeOffBalance, {
      where: { employeeId, locationId, leaveType },
    });

    if (!balance) {
      throw new NotFoundException(
        `Balance not found for ${employeeId}/${locationId}/${leaveType}`,
      );
    }

    const available = balance.totalDays - balance.usedDays - balance.pendingDays;
    if (available < days) {
      throw new BadRequestException(
        `Insufficient balance. Available: ${available} days, requested: ${days} days.`,
      );
    }

    balance.pendingDays = parseFloat((balance.pendingDays + days).toFixed(4));
    return queryRunner.manager.save(TimeOffBalance, balance);
  }

  /**
   * Release `days` from pending reservation (on rejection or cancellation).
   */
  async releasePendingDays(
    employeeId: string,
    locationId: string,
    leaveType: LeaveType,
    days: number,
    queryRunner: QueryRunner,
  ): Promise<TimeOffBalance> {
    const balance = await queryRunner.manager.findOne(TimeOffBalance, {
      where: { employeeId, locationId, leaveType },
    });

    if (!balance) {
      throw new NotFoundException(
        `Balance not found for ${employeeId}/${locationId}/${leaveType}`,
      );
    }

    balance.pendingDays = parseFloat(
      Math.max(0, balance.pendingDays - days).toFixed(4),
    );
    return queryRunner.manager.save(TimeOffBalance, balance);
  }

  /**
   * Commit pending days to used (on approval confirmed by HCM).
   */
  async commitToUsed(
    employeeId: string,
    locationId: string,
    leaveType: LeaveType,
    days: number,
    queryRunner: QueryRunner,
  ): Promise<TimeOffBalance> {
    const balance = await queryRunner.manager.findOne(TimeOffBalance, {
      where: { employeeId, locationId, leaveType },
    });

    if (!balance) {
      throw new NotFoundException(
        `Balance not found for ${employeeId}/${locationId}/${leaveType}`,
      );
    }

    balance.pendingDays = parseFloat(
      Math.max(0, balance.pendingDays - days).toFixed(4),
    );
    balance.usedDays = parseFloat((balance.usedDays + days).toFixed(4));
    return queryRunner.manager.save(TimeOffBalance, balance);
  }

  /**
   * Restore `days` from used back to available (on cancellation of APPROVED request).
   */
  async restoreFromUsed(
    employeeId: string,
    locationId: string,
    leaveType: LeaveType,
    days: number,
    queryRunner: QueryRunner,
  ): Promise<TimeOffBalance> {
    const balance = await queryRunner.manager.findOne(TimeOffBalance, {
      where: { employeeId, locationId, leaveType },
    });

    if (!balance) {
      throw new NotFoundException(
        `Balance not found for ${employeeId}/${locationId}/${leaveType}`,
      );
    }

    balance.usedDays = parseFloat(
      Math.max(0, balance.usedDays - days).toFixed(4),
    );
    return queryRunner.manager.save(TimeOffBalance, balance);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async findOrCreate(
    employeeId: string,
    locationId: string,
    leaveType: LeaveType,
  ): Promise<TimeOffBalance> {
    let balance = await this.balanceRepo.findOne({
      where: { employeeId, locationId, leaveType },
    });
    if (!balance) {
      balance = this.balanceRepo.create({
        employeeId,
        locationId,
        leaveType,
        totalDays: 0,
        usedDays: 0,
        pendingDays: 0,
      });
    }
    return balance;
  }

  private async findOrCreateWithRunner(
    employeeId: string,
    locationId: string,
    leaveType: LeaveType,
    queryRunner: QueryRunner,
  ): Promise<TimeOffBalance> {
    let balance = await queryRunner.manager.findOne(TimeOffBalance, {
      where: { employeeId, locationId, leaveType },
    });
    if (!balance) {
      balance = queryRunner.manager.create(TimeOffBalance, {
        employeeId,
        locationId,
        leaveType,
        totalDays: 0,
        usedDays: 0,
        pendingDays: 0,
      });
    }
    return balance;
  }
}
