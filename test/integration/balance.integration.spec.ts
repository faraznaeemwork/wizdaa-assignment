/**
 * Integration tests for BalanceService.
 * Uses a real in-memory SQLite database via TypeORM.
 * HcmService is mocked so no network calls are made.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BalanceService } from '../../src/balance/balance.service';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { SyncLog } from '../../src/sync/entities/sync-log.entity';
import { HcmService } from '../../src/hcm/hcm.service';
import { SyncService } from '../../src/sync/sync.service';
import { LeaveType } from '../../src/common/enums/leave-type.enum';
import { RequestStatus } from '../../src/common/enums/request-status.enum';
import { DataSource } from 'typeorm';

describe('BalanceService — integration', () => {
  let module: TestingModule;
  let service: BalanceService;
  let balanceRepo: Repository<TimeOffBalance>;
  let requestRepo: Repository<TimeOffRequest>;
  let dataSource: DataSource;
  let hcmService: jest.Mocked<HcmService>;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'sqlite',
          database: ':memory:',
          entities: [TimeOffBalance, TimeOffRequest, SyncLog],
          synchronize: true,
          dropSchema: true,
        }),
        TypeOrmModule.forFeature([TimeOffBalance, TimeOffRequest, SyncLog]),
      ],
      providers: [
        BalanceService,
        SyncService,
        {
          provide: HcmService,
          useValue: { getBalance: jest.fn() },
        },
      ],
    }).compile();

    service = module.get(BalanceService);
    balanceRepo = module.get(getRepositoryToken(TimeOffBalance));
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    dataSource = module.get(DataSource);
    hcmService = module.get(HcmService);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    // Clean state between tests
    await dataSource.query('DELETE FROM time_off_requests');
    await dataSource.query('DELETE FROM time_off_balances');
    jest.clearAllMocks();
  });

  // ---------------------------------------------------------------------------
  // syncFromHcm
  // ---------------------------------------------------------------------------

  describe('syncFromHcm', () => {
    it('creates a new balance record on first sync', async () => {
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 20, usedDays: 0, availableDays: 20,
      });

      const result = await service.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION);

      expect(result.totalDays).toBe(20);
      expect(result.usedDays).toBe(0);
      expect(result.pendingDays).toBe(0);

      const stored = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(stored).toBeDefined();
      expect(stored!.totalDays).toBe(20);
    });

    it('updates existing balance record on subsequent sync', async () => {
      // Pre-seed a balance
      await balanceRepo.save(balanceRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        totalDays: 10, usedDays: 2, pendingDays: 0,
      }));

      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 5, availableDays: 10,
      });

      const result = await service.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION);

      expect(result.totalDays).toBe(15);
      expect(result.usedDays).toBe(5);

      const count = await balanceRepo.count({ where: { employeeId: 'emp-1', locationId: 'loc-1' } });
      expect(count).toBe(1); // no duplicate
    });
  });

  // ---------------------------------------------------------------------------
  // reservePendingDays — real DB transactions
  // ---------------------------------------------------------------------------

  describe('reservePendingDays', () => {
    it('persists reservation atomically', async () => {
      await balanceRepo.save(balanceRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        totalDays: 15, usedDays: 3, pendingDays: 0,
      }));

      const qr = dataSource.createQueryRunner();
      await qr.connect();
      await qr.startTransaction();
      await service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 5, qr);
      await qr.commitTransaction();
      await qr.release();

      const bal = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(bal!.pendingDays).toBe(5);
    });

    it('rolls back on error (insufficient balance)', async () => {
      await balanceRepo.save(balanceRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        totalDays: 5, usedDays: 4, pendingDays: 0,
      }));

      const qr = dataSource.createQueryRunner();
      await qr.connect();
      await qr.startTransaction();

      await expect(
        service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 3, qr),
      ).rejects.toThrow(BadRequestException);

      await qr.rollbackTransaction();
      await qr.release();

      const bal = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(bal!.pendingDays).toBe(0); // unchanged
    });
  });

  // ---------------------------------------------------------------------------
  // processBatchSync
  // ---------------------------------------------------------------------------

  describe('processBatchSync', () => {
    it('updates multiple balances in a single transaction', async () => {
      await balanceRepo.save([
        balanceRepo.create({ employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 10, usedDays: 2, pendingDays: 0 }),
        balanceRepo.create({ employeeId: 'emp-2', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 8, usedDays: 0, pendingDays: 0 }),
      ]);

      const result = await service.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 12, usedDays: 2 },
          { employeeId: 'emp-2', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 10, usedDays: 1 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      expect(result.balancesUpdated).toBe(2);
      expect(result.conflicts).toHaveLength(0);

      const emp1 = await balanceRepo.findOne({ where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION } });
      const emp2 = await balanceRepo.findOne({ where: { employeeId: 'emp-2', locationId: 'loc-1', leaveType: LeaveType.VACATION } });

      expect(emp1!.totalDays).toBe(12);
      expect(emp2!.totalDays).toBe(10);
      expect(emp2!.usedDays).toBe(1);
    });

    it('creates new balance record for unknown employee via batch', async () => {
      const result = await service.processBatchSync({
        entries: [
          { employeeId: 'emp-new', locationId: 'loc-1', leaveType: LeaveType.SICK, totalDays: 5, usedDays: 0 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      expect(result.balancesUpdated).toBe(1);

      const bal = await balanceRepo.findOne({ where: { employeeId: 'emp-new', locationId: 'loc-1', leaveType: LeaveType.SICK } });
      expect(bal).toBeDefined();
      expect(bal!.totalDays).toBe(5);
    });

    it('detects conflict and flags pending requests', async () => {
      // Seed balance with 5 days pending
      await balanceRepo.save(balanceRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        totalDays: 15, usedDays: 3, pendingDays: 5,
      }));

      // Seed a pending request
      await requestRepo.save(requestRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-07-01', endDate: '2026-07-05',
        daysRequested: 5, status: RequestStatus.PENDING,
      }));

      // HCM sends batch: used jumped to 12, so new available = 15-12-5 = -2 (conflict)
      const result = await service.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 15, usedDays: 12 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0].affectedRequestIds).toHaveLength(1);

      // Pending request should be flagged for review
      const flaggedReq = await requestRepo.findOne({ where: { employeeId: 'emp-1', leaveType: LeaveType.VACATION } });
      expect(flaggedReq!.requiresReview).toBe(true);
    });

    it('does not conflict when available days remain non-negative', async () => {
      await balanceRepo.save(balanceRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        totalDays: 15, usedDays: 3, pendingDays: 2,
      }));

      // HCM increases used to 6, available = 15-6-2 = 7 → still fine
      const result = await service.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 15, usedDays: 6 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      expect(result.conflicts).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // getBalance
  // ---------------------------------------------------------------------------

  describe('getBalance', () => {
    it('returns persisted balance', async () => {
      await balanceRepo.save(balanceRepo.create({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        totalDays: 10, usedDays: 2, pendingDays: 1,
      }));

      const result = await service.getBalance('emp-1', 'loc-1');

      expect(result).toHaveLength(1);
      expect(result[0].availableDays).toBe(7);
    });
  });
});
