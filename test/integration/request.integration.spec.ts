/**
 * Integration tests for RequestService.
 * Uses a real in-memory SQLite database.
 * HcmService is mocked — no network calls.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RequestService } from '../../src/time-off-request/request.service';
import { BalanceService } from '../../src/balance/balance.service';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { SyncLog } from '../../src/sync/entities/sync-log.entity';
import { HcmService } from '../../src/hcm/hcm.service';
import { SyncService } from '../../src/sync/sync.service';
import { LeaveType } from '../../src/common/enums/leave-type.enum';
import { RequestStatus } from '../../src/common/enums/request-status.enum';
import { DataSource } from 'typeorm';

describe('RequestService — integration', () => {
  let module: TestingModule;
  let service: RequestService;
  let balanceRepo: Repository<TimeOffBalance>;
  let requestRepo: Repository<TimeOffRequest>;
  let hcmService: jest.Mocked<HcmService>;

  const seedBalance = (overrides: Partial<TimeOffBalance> = {}) =>
    balanceRepo.save(
      balanceRepo.create({
        employeeId: 'emp-1',
        locationId: 'loc-1',
        leaveType: LeaveType.VACATION,
        totalDays: 15,
        usedDays: 3,
        pendingDays: 0,
        ...overrides,
      }),
    );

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
        RequestService,
        BalanceService,
        SyncService,
        {
          provide: HcmService,
          useValue: {
            getBalance: jest.fn(),
            submitTimeOff: jest.fn(),
            cancelTimeOff: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get(RequestService);
    balanceRepo = module.get(getRepositoryToken(TimeOffBalance));
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    hcmService = module.get(HcmService);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    const ds = module.get(DataSource);
    await ds.query('DELETE FROM time_off_requests');
    await ds.query('DELETE FROM time_off_balances');
    jest.clearAllMocks();

    // Default HCM responses
    hcmService.getBalance.mockResolvedValue({
      employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
      totalDays: 15, usedDays: 3, availableDays: 12,
    });
    hcmService.submitTimeOff.mockResolvedValue({
      hcmRequestId: 'hcm-test-1',
      status: 'APPROVED',
      remainingBalance: 7,
    });
    hcmService.cancelTimeOff.mockResolvedValue(undefined);
  });

  // ---------------------------------------------------------------------------
  // Full create → approve flow
  // ---------------------------------------------------------------------------

  describe('Create → Approve lifecycle', () => {
    it('creates, approves request and reflects in balance', async () => {
      await seedBalance();

      const request = await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });

      expect(request.status).toBe(RequestStatus.PENDING);

      // Balance should have 5 days reserved as pending
      const balAfterCreate = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(balAfterCreate!.pendingDays).toBe(5);
      expect(balAfterCreate!.usedDays).toBe(3); // not yet used

      const approved = await service.approveRequest(request.id, { managerNote: 'Approved!' });

      expect(approved.status).toBe(RequestStatus.APPROVED);
      expect(approved.hcmRequestId).toBe('hcm-test-1');
      expect(approved.hcmConfirmed).toBe(true);

      // Balance: pending cleared, used incremented
      const balAfterApprove = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(balAfterApprove!.pendingDays).toBe(0);
      expect(balAfterApprove!.usedDays).toBe(8); // 3 + 5
    });
  });

  // ---------------------------------------------------------------------------
  // Create → Reject flow
  // ---------------------------------------------------------------------------

  describe('Create → Reject lifecycle', () => {
    it('rejects request and restores available balance', async () => {
      await seedBalance();

      const request = await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });

      const rejected = await service.rejectRequest(request.id, { managerNote: 'No cover' });
      expect(rejected.status).toBe(RequestStatus.REJECTED);

      const bal = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(bal!.pendingDays).toBe(0);
      expect(bal!.usedDays).toBe(3); // unchanged
    });
  });

  // ---------------------------------------------------------------------------
  // Create → Cancel (PENDING) flow
  // ---------------------------------------------------------------------------

  describe('Create → Cancel (PENDING) flow', () => {
    it('cancels pending request and releases days', async () => {
      await seedBalance();

      const request = await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });

      const cancelled = await service.cancelRequest(request.id);
      expect(cancelled.status).toBe(RequestStatus.CANCELLED);

      const bal = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(bal!.pendingDays).toBe(0);
      expect(hcmService.cancelTimeOff).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Create → Approve → Cancel (APPROVED) flow
  // ---------------------------------------------------------------------------

  describe('Create → Approve → Cancel (APPROVED) flow', () => {
    it('cancels approved request, calls HCM cancel and restores used days', async () => {
      await seedBalance();

      const request = await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });
      await service.approveRequest(request.id, {});

      const cancelled = await service.cancelRequest(request.id);
      expect(cancelled.status).toBe(RequestStatus.CANCELLED);
      expect(hcmService.cancelTimeOff).toHaveBeenCalledWith('hcm-test-1');

      const bal = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(bal!.usedDays).toBe(3); // restored to original
      expect(bal!.pendingDays).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Concurrent request protection
  // ---------------------------------------------------------------------------

  describe('Balance integrity — sequential exhaustion', () => {
    /**
     * SQLite does not support concurrent write transactions on a single connection.
     * This test verifies the same invariant sequentially: once the first request
     * reserves the available days, the second request must be rejected.
     */
    it('second request is rejected after first exhausts available balance', async () => {
      await seedBalance({ totalDays: 10, usedDays: 3, pendingDays: 0 }); // 7 available

      // First request: reserves 5 days (7 available → 2 remaining)
      await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });

      // Second request: 5 days but only 2 available → must be rejected
      await expect(
        service.createRequest({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
          startDate: '2026-07-01', endDate: '2026-07-05', daysRequested: 5,
        }),
      ).rejects.toThrow(BadRequestException);

      const bal = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });

      // Total reserved should never exceed available
      const totalReserved = bal!.usedDays + bal!.pendingDays;
      expect(totalReserved).toBeLessThanOrEqual(bal!.totalDays);
      expect(bal!.pendingDays).toBe(5); // only the first reservation
    });
  });

  // ---------------------------------------------------------------------------
  // Balance drift detection
  // ---------------------------------------------------------------------------

  describe('HCM balance drift detection', () => {
    it('re-syncs when HCM reports lower balance than local and rejects if then insufficient', async () => {
      // Local has 15 total / 3 used, but HCM has been updated externally to 6/5
      await seedBalance({ totalDays: 15, usedDays: 3 });

      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 6, usedDays: 5, availableDays: 1, // only 1 day available
      });

      await expect(
        service.createRequest({
          employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
          startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
        }),
      ).rejects.toThrow(BadRequestException);

      // Local should now be synced with HCM values
      const bal = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(bal!.totalDays).toBe(6);
      expect(bal!.usedDays).toBe(5);
    });
  });

  // ---------------------------------------------------------------------------
  // Edge cases
  // ---------------------------------------------------------------------------

  describe('Edge cases', () => {
    it('allows requesting fractional days (0.5)', async () => {
      await seedBalance();

      const request = await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-01', daysRequested: 0.5,
      });

      expect(request.daysRequested).toBe(0.5);

      const bal = await balanceRepo.findOne({
        where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION },
      });
      expect(bal!.pendingDays).toBe(0.5);
    });

    it('multiple separate employees can independently request without interference', async () => {
      // emp-1 balance
      await seedBalance({ employeeId: 'emp-1' });
      // emp-2 balance (same location)
      await balanceRepo.save(balanceRepo.create({
        employeeId: 'emp-2', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        totalDays: 10, usedDays: 0, pendingDays: 0,
      }));

      hcmService.getBalance.mockImplementation(async (empId) => ({
        employeeId: empId, locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: empId === 'emp-1' ? 15 : 10,
        usedDays: empId === 'emp-1' ? 3 : 0,
        availableDays: empId === 'emp-1' ? 12 : 10,
      }));

      // SQLite requires sequential transactions — run sequentially but verify isolation
      const req1 = await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });
      const req2 = await service.createRequest({
        employeeId: 'emp-2', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
      });

      expect(req1.status).toBe(RequestStatus.PENDING);
      expect(req2.status).toBe(RequestStatus.PENDING);

      const bal1 = await balanceRepo.findOne({ where: { employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION } });
      const bal2 = await balanceRepo.findOne({ where: { employeeId: 'emp-2', locationId: 'loc-1', leaveType: LeaveType.VACATION } });

      expect(bal1!.pendingDays).toBe(5);
      expect(bal2!.pendingDays).toBe(5);
    });

    it('getRequests returns only matching status', async () => {
      await seedBalance();

      const r1 = await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-06-01', endDate: '2026-06-03', daysRequested: 3,
      });
      await service.rejectRequest(r1.id, {});

      const r2 = await service.createRequest({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: LeaveType.VACATION,
        startDate: '2026-07-01', endDate: '2026-07-03', daysRequested: 2,
      });

      const pending = await service.getRequests({ status: RequestStatus.PENDING });
      const rejected = await service.getRequests({ status: RequestStatus.REJECTED });

      expect(pending.map((r) => r.id)).toContain(r2.id);
      expect(pending.map((r) => r.id)).not.toContain(r1.id);
      expect(rejected.map((r) => r.id)).toContain(r1.id);
    });
  });
});
