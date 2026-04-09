/**
 * Additional unit tests for RequestService — edge cases and scenarios
 * not covered by the main request.service.spec.ts.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryRunner, Repository } from 'typeorm';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RequestService } from '../../src/time-off-request/request.service';
import { TimeOffRequest } from '../../src/time-off-request/entities/time-off-request.entity';
import { BalanceService } from '../../src/balance/balance.service';
import { HcmService } from '../../src/hcm/hcm.service';
import { TimeOffBalance } from '../../src/balance/entities/time-off-balance.entity';
import { LeaveType } from '../../src/common/enums/leave-type.enum';
import { RequestStatus } from '../../src/common/enums/request-status.enum';

const makeBalance = (overrides: Partial<TimeOffBalance> = {}): TimeOffBalance => {
  const b = new TimeOffBalance();
  b.id = 'bal-1';
  b.employeeId = 'emp-1';
  b.locationId = 'loc-1';
  b.leaveType = LeaveType.VACATION;
  b.totalDays = 15;
  b.usedDays = 3;
  b.pendingDays = 0;
  return Object.assign(b, overrides);
};

const makeRequest = (overrides: Partial<TimeOffRequest> = {}): TimeOffRequest => {
  const r = new TimeOffRequest();
  r.id = 'req-1';
  r.employeeId = 'emp-1';
  r.locationId = 'loc-1';
  r.leaveType = LeaveType.VACATION;
  r.startDate = '2026-06-01';
  r.endDate = '2026-06-05';
  r.daysRequested = 5;
  r.status = RequestStatus.PENDING;
  r.hcmConfirmed = false;
  return Object.assign(r, overrides);
};

const makeQr = (existingRequest?: TimeOffRequest): QueryRunner =>
  ({
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: {
      findOne: jest.fn().mockResolvedValue(existingRequest),
      save: jest.fn().mockImplementation((_, e) => Promise.resolve(e)),
      create: jest.fn().mockImplementation((_, d) => Object.assign(new TimeOffRequest(), d)),
    },
  }) as unknown as QueryRunner;

describe('RequestService — additional unit tests', () => {
  let service: RequestService;
  let requestRepo: jest.Mocked<Repository<TimeOffRequest>>;
  let balanceService: jest.Mocked<BalanceService>;
  let hcmService: jest.Mocked<HcmService>;
  let dataSource: jest.Mocked<DataSource>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RequestService,
        {
          provide: getRepositoryToken(TimeOffRequest),
          useValue: {
            findOne: jest.fn(),
            find: jest.fn(),
            create: jest.fn(),
            save: jest.fn(),
          },
        },
        {
          provide: BalanceService,
          useValue: {
            getOrSyncBalance: jest.fn(),
            syncFromHcm: jest.fn(),
            reservePendingDays: jest.fn().mockResolvedValue({}),
            releasePendingDays: jest.fn().mockResolvedValue({}),
            commitToUsed: jest.fn().mockResolvedValue({}),
            restoreFromUsed: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: HcmService,
          useValue: {
            getBalance: jest.fn(),
            submitTimeOff: jest.fn(),
            cancelTimeOff: jest.fn(),
          },
        },
        {
          provide: DataSource,
          useValue: { createQueryRunner: jest.fn() },
        },
      ],
    }).compile();

    service = module.get(RequestService);
    requestRepo = module.get(getRepositoryToken(TimeOffRequest));
    balanceService = module.get(BalanceService);
    hcmService = module.get(HcmService);
    dataSource = module.get(DataSource);
  });

  // ---------------------------------------------------------------------------
  // createRequest — additional scenarios
  // ---------------------------------------------------------------------------

  describe('createRequest — additional scenarios', () => {
    const createDto = {
      employeeId: 'emp-1',
      locationId: 'loc-1',
      leaveType: LeaveType.VACATION,
      startDate: '2026-06-01',
      endDate: '2026-06-05',
      daysRequested: 5,
    };

    it('includes employeeNote in created request', async () => {
      const balance = makeBalance();
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      });

      const qr = makeQr();
      dataSource.createQueryRunner.mockReturnValue(qr);

      await service.createRequest({ ...createDto, employeeNote: 'Family trip' });

      expect(qr.manager.create).toHaveBeenCalledWith(
        TimeOffRequest,
        expect.objectContaining({ employeeNote: 'Family trip' }),
      );
    });

    it('throws BadRequestException when daysRequested is 0', async () => {
      await expect(
        service.createRequest({ ...createDto, daysRequested: 0 }),
      ).rejects.toThrow(BadRequestException);

      // Should not reach balance check
      expect(balanceService.getOrSyncBalance).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when daysRequested is negative', async () => {
      await expect(
        service.createRequest({ ...createDto, daysRequested: -3 }),
      ).rejects.toThrow(BadRequestException);

      expect(balanceService.getOrSyncBalance).not.toHaveBeenCalled();
    });

    it('creates request with exact available days', async () => {
      const balance = makeBalance({ totalDays: 5, usedDays: 0, pendingDays: 0 }); // 5 available
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 5, usedDays: 0, availableDays: 5,
      });

      const qr = makeQr();
      dataSource.createQueryRunner.mockReturnValue(qr);

      await expect(
        service.createRequest({ ...createDto, daysRequested: 5 }),
      ).resolves.toBeDefined();
    });

    it('syncs HCM balance when HCM shows lower totalDays', async () => {
      const staleLocal = makeBalance({ totalDays: 20, usedDays: 3 }); // 17 available
      const syncedBalance = makeBalance({ totalDays: 8, usedDays: 3 }); // 5 available

      balanceService.getOrSyncBalance.mockResolvedValue(staleLocal);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 8, usedDays: 3, availableDays: 5,
      });
      balanceService.syncFromHcm.mockResolvedValue(syncedBalance);

      const qr = makeQr();
      dataSource.createQueryRunner.mockReturnValue(qr);

      // 5 days available after sync — exactly enough
      await service.createRequest(createDto);

      expect(balanceService.syncFromHcm).toHaveBeenCalled();
    });

    it('releases QueryRunner on success', async () => {
      const balance = makeBalance();
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      });

      const qr = makeQr();
      dataSource.createQueryRunner.mockReturnValue(qr);

      await service.createRequest(createDto);

      expect(qr.release).toHaveBeenCalled();
    });

    it('releases QueryRunner even when rollback occurs', async () => {
      const balance = makeBalance();
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.getBalance.mockResolvedValue({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      });

      const qr = makeQr();
      dataSource.createQueryRunner.mockReturnValue(qr);
      balanceService.reservePendingDays.mockRejectedValue(new Error('DB lock'));

      await service.createRequest(createDto).catch(() => {});

      expect(qr.release).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // approveRequest — additional scenarios
  // ---------------------------------------------------------------------------

  describe('approveRequest — additional scenarios', () => {
    it('throws ServiceUnavailableException when HCM is down (not auto-reject)', async () => {
      const request = makeRequest();
      const balance = makeBalance({ pendingDays: 5 });

      requestRepo.findOne.mockResolvedValue(request);
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.submitTimeOff.mockRejectedValue(new ServiceUnavailableException('HCM down'));

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      await expect(service.approveRequest('req-1', {})).rejects.toThrow(ServiceUnavailableException);
    });

    it('stores managerNote on approved request', async () => {
      const request = makeRequest();
      const balance = makeBalance({ pendingDays: 5 });

      requestRepo.findOne.mockResolvedValue(request);
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.submitTimeOff.mockResolvedValue({
        hcmRequestId: 'hcm-123', status: 'APPROVED', remainingBalance: 7,
      });

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.approveRequest('req-1', { managerNote: 'Looks good' });

      expect(result.managerNote).toBe('Looks good');
    });

    it('throws NotFoundException when request does not exist', async () => {
      requestRepo.findOne.mockResolvedValue(null);
      await expect(service.approveRequest('nonexistent', {})).rejects.toThrow(NotFoundException);
    });

    it('throws when trying to approve a CANCELLED request', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: RequestStatus.CANCELLED }));
      await expect(service.approveRequest('req-1', {})).rejects.toThrow(BadRequestException);
    });

    it('sets hcmConfirmed to true on approval', async () => {
      const request = makeRequest();
      const balance = makeBalance({ pendingDays: 5 });

      requestRepo.findOne.mockResolvedValue(request);
      balanceService.getOrSyncBalance.mockResolvedValue(balance);
      hcmService.submitTimeOff.mockResolvedValue({
        hcmRequestId: 'hcm-999', status: 'APPROVED', remainingBalance: 5,
      });

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.approveRequest('req-1', {});

      expect(result.hcmConfirmed).toBe(true);
      expect(result.hcmRequestId).toBe('hcm-999');
    });
  });

  // ---------------------------------------------------------------------------
  // rejectRequest — additional scenarios
  // ---------------------------------------------------------------------------

  describe('rejectRequest — additional scenarios', () => {
    it('throws NotFoundException when request does not exist', async () => {
      requestRepo.findOne.mockResolvedValue(null);
      await expect(service.rejectRequest('nonexistent', {})).rejects.toThrow(NotFoundException);
    });

    it('throws when trying to reject a CANCELLED request', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: RequestStatus.CANCELLED }));
      await expect(service.rejectRequest('req-1', {})).rejects.toThrow(BadRequestException);
    });

    it('stores managerNote on rejection', async () => {
      const request = makeRequest();
      requestRepo.findOne.mockResolvedValue(request);

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      const result = await service.rejectRequest('req-1', { managerNote: 'Too many people off' });

      expect(result.managerNote).toBe('Too many people off');
    });

    it('releases QueryRunner after rejection', async () => {
      const request = makeRequest();
      requestRepo.findOne.mockResolvedValue(request);

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      await service.rejectRequest('req-1', {});

      expect(qr.release).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // cancelRequest — additional scenarios
  // ---------------------------------------------------------------------------

  describe('cancelRequest — additional scenarios', () => {
    it('throws NotFoundException when request does not exist', async () => {
      requestRepo.findOne.mockResolvedValue(null);
      await expect(service.cancelRequest('nonexistent')).rejects.toThrow(NotFoundException);
    });

    it('throws when cancelling an already CANCELLED request', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: RequestStatus.CANCELLED }));
      await expect(service.cancelRequest('req-1')).rejects.toThrow(BadRequestException);
    });

    it('propagates error when HCM cancel fails for APPROVED request', async () => {
      // Service calls HCM cancel BEFORE creating the QueryRunner,
      // so when HCM fails, the error propagates directly without a DB rollback.
      const request = makeRequest({ status: RequestStatus.APPROVED, hcmRequestId: 'hcm-abc' });
      requestRepo.findOne.mockResolvedValue(request);
      hcmService.cancelTimeOff.mockRejectedValue(new ServiceUnavailableException('HCM down'));

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      await expect(service.cancelRequest('req-1')).rejects.toThrow(ServiceUnavailableException);
    });

    it('releases QueryRunner after successful cancel of PENDING request', async () => {
      const request = makeRequest({ status: RequestStatus.PENDING });
      requestRepo.findOne.mockResolvedValue(request);

      const qr = makeQr(request);
      dataSource.createQueryRunner.mockReturnValue(qr);

      await service.cancelRequest('req-1');

      expect(qr.release).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // getRequests — additional scenarios
  // ---------------------------------------------------------------------------

  describe('getRequests — additional scenarios', () => {
    it('returns empty array when no requests match', async () => {
      requestRepo.find.mockResolvedValue([]);

      const result = await service.getRequests({ employeeId: 'emp-no-requests' });

      expect(result).toEqual([]);
    });

    it('filters by locationId when provided', async () => {
      requestRepo.find.mockResolvedValue([]);

      await service.getRequests({ locationId: 'loc-nyc' });

      expect(requestRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ locationId: 'loc-nyc' }),
        }),
      );
    });

    it('returns multiple requests ordered by createdAt DESC', async () => {
      requestRepo.find.mockResolvedValue([]);

      await service.getRequests({});

      expect(requestRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({ order: { createdAt: 'DESC' } }),
      );
    });
  });
});
