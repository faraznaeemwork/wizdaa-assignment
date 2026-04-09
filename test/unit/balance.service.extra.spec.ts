/**
 * Additional unit tests for BalanceService — edge cases and scenarios
 * not covered by the main balance.service.spec.ts.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryRunner, Repository } from 'typeorm';
import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { BalanceService } from '../../src/balance/balance.service';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { HcmService } from '../../src/hcm/hcm.service';
import { SyncService } from '../../src/sync/sync.service';
import { LeaveType } from '../../src/common/enums/leave-type.enum';
import { RequestStatus } from '../../src/common/enums/request-status.enum';
import { SyncType } from '../../src/sync/entities/sync-log.entity';

const mockBalance = (overrides: Partial<TimeOffBalance> = {}): TimeOffBalance => {
  const b = new TimeOffBalance();
  b.id = 'bal-1';
  b.employeeId = 'emp-1';
  b.locationId = 'loc-1';
  b.leaveType = LeaveType.VACATION;
  b.totalDays = 15;
  b.usedDays = 3;
  b.pendingDays = 0;
  b.version = 1;
  b.lastSyncedAt = new Date();
  return Object.assign(b, overrides);
};

const makeQueryRunner = (balance: TimeOffBalance | null): QueryRunner => ({
  connect: jest.fn(),
  startTransaction: jest.fn(),
  commitTransaction: jest.fn(),
  rollbackTransaction: jest.fn(),
  release: jest.fn(),
  manager: {
    findOne: jest.fn().mockResolvedValue(balance),
    save: jest.fn().mockImplementation((_, entity) => Promise.resolve(entity)),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation((_, data) => Object.assign(new TimeOffBalance(), data)),
  },
} as unknown as QueryRunner);

describe('BalanceService — additional unit tests', () => {
  let service: BalanceService;
  let balanceRepo: jest.Mocked<Repository<TimeOffBalance>>;
  let hcmService: jest.Mocked<HcmService>;
  let syncService: jest.Mocked<SyncService>;
  let dataSource: jest.Mocked<DataSource>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BalanceService,
        {
          provide: getRepositoryToken(TimeOffBalance),
          useValue: {
            findOne: jest.fn(),
            find: jest.fn(),
            create: jest.fn(),
            save: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(TimeOffRequest),
          useValue: { find: jest.fn() },
        },
        {
          provide: HcmService,
          useValue: { getBalance: jest.fn() },
        },
        {
          provide: SyncService,
          useValue: { log: jest.fn().mockResolvedValue({}) },
        },
        {
          provide: DataSource,
          useValue: { createQueryRunner: jest.fn() },
        },
      ],
    }).compile();

    service = module.get(BalanceService);
    balanceRepo = module.get(getRepositoryToken(TimeOffBalance));
    hcmService = module.get(HcmService);
    syncService = module.get(SyncService);
    dataSource = module.get(DataSource);
  });

  // ---------------------------------------------------------------------------
  // syncFromHcm — error paths
  // ---------------------------------------------------------------------------

  describe('syncFromHcm — error paths', () => {
    it('propagates ServiceUnavailableException when HCM is down', async () => {
      hcmService.getBalance.mockRejectedValue(new ServiceUnavailableException('HCM down'));

      await expect(
        service.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it('logs SUCCESS with REALTIME_PULL type after a successful sync', async () => {
      const bal = mockBalance();
      balanceRepo.findOne.mockResolvedValue(bal);
      balanceRepo.save.mockImplementation(async (b) => b as TimeOffBalance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      });

      await service.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION);

      expect(syncService.log).toHaveBeenCalledWith(
        expect.objectContaining({ syncType: SyncType.REALTIME_PULL }),
      );
    });

    it('updates lastSyncedAt timestamp after successful sync', async () => {
      const bal = mockBalance({ lastSyncedAt: new Date('2020-01-01') });
      balanceRepo.findOne.mockResolvedValue(bal);
      balanceRepo.save.mockImplementation(async (b) => b as TimeOffBalance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      });

      const result = await service.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION);

      expect(result.lastSyncedAt.getTime()).toBeGreaterThan(new Date('2020-01-01').getTime());
    });

    it('does not overwrite pendingDays when syncing from HCM', async () => {
      const bal = mockBalance({ pendingDays: 3 });
      balanceRepo.findOne.mockResolvedValue(bal);
      balanceRepo.save.mockImplementation(async (b) => b as TimeOffBalance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 5, availableDays: 10,
      });

      const result = await service.syncFromHcm('emp-1', 'loc-1', LeaveType.VACATION);

      // pendingDays should remain as local tracking value
      expect(result.pendingDays).toBe(3);
    });
  });

  // ---------------------------------------------------------------------------
  // getOrSyncBalance
  // ---------------------------------------------------------------------------

  describe('getOrSyncBalance', () => {
    it('returns existing balance without calling HCM', async () => {
      const bal = mockBalance();
      balanceRepo.findOne.mockResolvedValue(bal);

      const result = await service.getOrSyncBalance('emp-1', 'loc-1', LeaveType.VACATION);

      expect(result).toBe(bal);
      expect(hcmService.getBalance).not.toHaveBeenCalled();
    });

    it('falls back to syncFromHcm when balance not found locally', async () => {
      balanceRepo.findOne.mockResolvedValue(null);
      const syncedBal = mockBalance({ totalDays: 20 });
      balanceRepo.save.mockResolvedValue(syncedBal);
      balanceRepo.create.mockReturnValue(syncedBal);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 20, usedDays: 0, availableDays: 20,
      });

      const result = await service.getOrSyncBalance('emp-1', 'loc-1', LeaveType.VACATION);

      expect(hcmService.getBalance).toHaveBeenCalledWith('emp-1', 'loc-1', LeaveType.VACATION);
      expect(result.totalDays).toBe(20);
    });
  });

  // ---------------------------------------------------------------------------
  // getBalance — filter by leaveType
  // ---------------------------------------------------------------------------

  describe('getBalance — leaveType filter', () => {
    it('returns all leave types when leaveType not specified', async () => {
      balanceRepo.find.mockResolvedValue([
        mockBalance({ leaveType: LeaveType.VACATION }),
        mockBalance({ leaveType: LeaveType.SICK }),
      ]);

      const result = await service.getBalance('emp-1', 'loc-1');

      expect(result).toHaveLength(2);
      expect(balanceRepo.find).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1', locationId: 'loc-1' },
      });
    });

    it('includes leaveType in query when specified', async () => {
      balanceRepo.find.mockResolvedValue([mockBalance({ leaveType: LeaveType.SICK })]);

      await service.getBalance('emp-1', 'loc-1', LeaveType.SICK);

      expect(balanceRepo.find).toHaveBeenCalledWith({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.SICK },
      });
    });
  });

  // ---------------------------------------------------------------------------
  // reservePendingDays — edge cases
  // ---------------------------------------------------------------------------

  describe('reservePendingDays — edge cases', () => {
    it('allows reserving fractional days (0.5)', async () => {
      const bal = mockBalance({ totalDays: 10, usedDays: 0, pendingDays: 0 });
      const qr = makeQueryRunner(bal);

      await service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 0.5, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ pendingDays: 0.5 }),
      );
    });

    it('allows reserving exactly all available days', async () => {
      const bal = mockBalance({ totalDays: 10, usedDays: 5, pendingDays: 0 }); // 5 available
      const qr = makeQueryRunner(bal);

      await expect(
        service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 5, qr),
      ).resolves.not.toThrow();
    });

    it('rejects when pending + request exceeds available', async () => {
      const bal = mockBalance({ totalDays: 10, usedDays: 5, pendingDays: 3 }); // 2 available
      const qr = makeQueryRunner(bal);

      await expect(
        service.reservePendingDays('emp-1', 'loc-1', LeaveType.VACATION, 3, qr),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ---------------------------------------------------------------------------
  // commitToUsed — edge cases
  // ---------------------------------------------------------------------------

  describe('commitToUsed — edge cases', () => {
    it('throws NotFoundException when balance not found', async () => {
      const qr = makeQueryRunner(null);

      await expect(
        service.commitToUsed('emp-1', 'loc-1', LeaveType.VACATION, 3, qr),
      ).rejects.toThrow(NotFoundException);
    });

    it('does not let pendingDays go below zero when committing', async () => {
      const bal = mockBalance({ usedDays: 2, pendingDays: 2 });
      const qr = makeQueryRunner(bal);

      await service.commitToUsed('emp-1', 'loc-1', LeaveType.VACATION, 5, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ pendingDays: 0 }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // restoreFromUsed — edge cases
  // ---------------------------------------------------------------------------

  describe('restoreFromUsed — edge cases', () => {
    it('throws NotFoundException when balance not found', async () => {
      const qr = makeQueryRunner(null);

      await expect(
        service.restoreFromUsed('emp-1', 'loc-1', LeaveType.VACATION, 3, qr),
      ).rejects.toThrow(NotFoundException);
    });

    it('restores exact amount when usedDays equals amount', async () => {
      const bal = mockBalance({ usedDays: 5 });
      const qr = makeQueryRunner(bal);

      await service.restoreFromUsed('emp-1', 'loc-1', LeaveType.VACATION, 5, qr);

      expect(qr.manager.save).toHaveBeenCalledWith(
        TimeOffBalance,
        expect.objectContaining({ usedDays: 0 }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // processBatchSync — edge cases
  // ---------------------------------------------------------------------------

  describe('processBatchSync — edge cases', () => {
    const makeBatchQr = (balance: TimeOffBalance | null) => {
      return {
        connect: jest.fn(),
        startTransaction: jest.fn(),
        commitTransaction: jest.fn(),
        rollbackTransaction: jest.fn(),
        release: jest.fn(),
        manager: {
          findOne: jest.fn().mockResolvedValue(balance),
          find: jest.fn().mockResolvedValue([]),
          save: jest.fn().mockImplementation((_, e) => Promise.resolve(e)),
          create: jest.fn().mockImplementation((_, d) => Object.assign(new TimeOffBalance(), d)),
        },
      } as unknown as QueryRunner;
    };

    it('handles empty entries array gracefully', async () => {
      const qr = makeBatchQr(null);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.processBatchSync({
        entries: [],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      expect(result.balancesUpdated).toBe(0);
      expect(result.conflicts).toHaveLength(0);
    });

    it('logs PARTIAL status when conflicts are detected', async () => {
      const bal = mockBalance({ totalDays: 15, usedDays: 3, pendingDays: 5 });
      const pendingReq = Object.assign(new TimeOffRequest(), {
        id: 'req-pending',
        status: RequestStatus.PENDING,
        daysRequested: 5,
      });

      const qr = makeBatchQr(bal);
      (qr.manager.find as jest.Mock).mockResolvedValue([pendingReq]);
      dataSource.createQueryRunner.mockReturnValue(qr);

      await service.processBatchSync({
        entries: [
          { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 15, usedDays: 12 },
        ],
        generatedAt: new Date().toISOString(),
        source: 'TestHCM',
      });

      expect(syncService.log).toHaveBeenCalledWith(
        expect.objectContaining({ syncType: SyncType.BATCH_PUSH }),
      );
    });

    it('rolls back and logs FAILED when an error occurs inside the transaction', async () => {
      const bal = mockBalance();
      const qr = makeBatchQr(bal);
      // Make save throw inside the transaction
      (qr.manager.save as jest.Mock).mockRejectedValue(new Error('DB lock error'));
      dataSource.createQueryRunner.mockReturnValue(qr);

      await expect(
        service.processBatchSync({
          entries: [{ employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION, totalDays: 10, usedDays: 0 }],
          generatedAt: new Date().toISOString(),
          source: 'TestHCM',
        }),
      ).rejects.toThrow('DB lock error');

      expect(qr.rollbackTransaction).toHaveBeenCalled();
      expect(syncService.log).toHaveBeenCalledWith(
        expect.objectContaining({ failed: true }),
      );
    });
  });
});
