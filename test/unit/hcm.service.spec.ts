/**
 * Unit tests for HcmService.
 * All HTTP calls are mocked via HttpService — no real network activity.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { AxiosError, AxiosResponse } from 'axios';
import { HcmService } from '../../src/hcm/hcm.service';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeAxiosResponse = <T>(data: T, status = 200): AxiosResponse<T> =>
  ({
    data,
    status,
    statusText: 'OK',
    headers: {},
    config: {} as any,
  }) as AxiosResponse<T>;

const makeAxiosError = (status: number, data: any = {}): AxiosError => {
  const err = new Error(`Request failed with status code ${status}`) as AxiosError;
  err.isAxiosError = true;
  err.response = { status, data, statusText: '', headers: {}, config: {} as any };
  return err;
};

const makeNetworkError = (): AxiosError => {
  const err = new Error('Network Error') as AxiosError;
  err.isAxiosError = true;
  err.response = undefined;
  return err;
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('HcmService — unit', () => {
  let service: HcmService;
  let httpService: jest.Mocked<HttpService>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HcmService,
        {
          provide: HttpService,
          useValue: {
            get: jest.fn(),
            post: jest.fn(),
            delete: jest.fn(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              const cfg: Record<string, any> = {
                'hcm.baseUrl': 'http://mock-hcm:3001',
                'hcm.apiKey': 'test-key',
                'hcm.timeoutMs': 100,
                'hcm.retryAttempts': 2,
              };
              return cfg[key];
            }),
          },
        },
      ],
    }).compile();

    service = module.get(HcmService);
    httpService = module.get(HttpService);
  });

  // ---------------------------------------------------------------------------
  // getBalance
  // ---------------------------------------------------------------------------

  describe('getBalance', () => {
    it('returns balance data on success', async () => {
      const mockData = {
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 15, usedDays: 3, availableDays: 12,
      };
      httpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      const result = await service.getBalance('emp-1', 'loc-1', 'VACATION');

      expect(result).toEqual(mockData);
      expect(httpService.get).toHaveBeenCalledWith(
        'http://mock-hcm:3001/api/balances/emp-1/loc-1/VACATION',
        expect.objectContaining({ headers: { 'x-api-key': 'test-key' } }),
      );
    });

    it('throws ServiceUnavailableException after all retries exhausted (network error)', async () => {
      httpService.get.mockReturnValue(throwError(() => makeNetworkError()));

      await expect(service.getBalance('emp-1', 'loc-1', 'VACATION'))
        .rejects.toThrow(ServiceUnavailableException);

      expect(httpService.get).toHaveBeenCalledTimes(2); // retryAttempts = 2
    });

    it('throws ServiceUnavailableException on repeated 5xx from HCM', async () => {
      httpService.get.mockReturnValue(throwError(() => makeAxiosError(503)));

      await expect(service.getBalance('emp-1', 'loc-1', 'VACATION'))
        .rejects.toThrow(ServiceUnavailableException);
    });

    it('throws BadRequestException immediately on 404 (no retry)', async () => {
      httpService.get.mockReturnValue(throwError(() => makeAxiosError(404, { message: 'Balance not found' })));

      await expect(service.getBalance('emp-1', 'loc-1', 'VACATION'))
        .rejects.toThrow(BadRequestException);

      // Should NOT retry on 4xx
      expect(httpService.get).toHaveBeenCalledTimes(1);
    });

    it('throws BadRequestException with HCM message on 400', async () => {
      httpService.get.mockReturnValue(
        throwError(() => makeAxiosError(400, { message: 'Invalid leave type' })),
      );

      await expect(service.getBalance('emp-1', 'loc-1', 'INVALID'))
        .rejects.toThrow('HCM error: Invalid leave type');
    });

    it('throws BadRequestException using error field when message is absent', async () => {
      httpService.get.mockReturnValue(
        throwError(() => makeAxiosError(422, { error: 'Unprocessable entity' })),
      );

      const err = await service.getBalance('emp-1', 'loc-1', 'VACATION').catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toContain('Unprocessable entity');
    });

    it('succeeds on second attempt after transient 503', async () => {
      const mockData = {
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 10, usedDays: 0, availableDays: 10,
      };
      httpService.get
        .mockReturnValueOnce(throwError(() => makeAxiosError(503)))
        .mockReturnValueOnce(of(makeAxiosResponse(mockData)));

      const result = await service.getBalance('emp-1', 'loc-1', 'VACATION');

      expect(result.totalDays).toBe(10);
      expect(httpService.get).toHaveBeenCalledTimes(2);
    });

    it('sends correct timeout in request config', async () => {
      httpService.get.mockReturnValue(of(makeAxiosResponse({
        employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
        totalDays: 5, usedDays: 0, availableDays: 5,
      })));

      await service.getBalance('emp-1', 'loc-1', 'VACATION');

      expect(httpService.get).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ timeout: 100 }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // submitTimeOff
  // ---------------------------------------------------------------------------

  describe('submitTimeOff', () => {
    const payload = {
      employeeId: 'emp-1', locationId: 'loc-1', leaveType: 'VACATION',
      startDate: '2026-06-01', endDate: '2026-06-05', daysRequested: 5,
    };

    it('returns HCM approval response on success', async () => {
      const mockResponse = { hcmRequestId: 'hcm-abc', status: 'APPROVED' as const, remainingBalance: 10 };
      httpService.post.mockReturnValue(of(makeAxiosResponse(mockResponse)));

      const result = await service.submitTimeOff(payload);

      expect(result.hcmRequestId).toBe('hcm-abc');
      expect(result.status).toBe('APPROVED');
      expect(httpService.post).toHaveBeenCalledWith(
        'http://mock-hcm:3001/api/time-off',
        payload,
        expect.objectContaining({ headers: { 'x-api-key': 'test-key' } }),
      );
    });

    it('throws BadRequestException on INSUFFICIENT_BALANCE (400) — no retry', async () => {
      httpService.post.mockReturnValue(
        throwError(() => makeAxiosError(400, { message: 'Insufficient balance' })),
      );

      await expect(service.submitTimeOff(payload)).rejects.toThrow(BadRequestException);
      expect(httpService.post).toHaveBeenCalledTimes(1); // no retry on 4xx
    });

    it('retries and throws ServiceUnavailableException after all 503s', async () => {
      httpService.post.mockReturnValue(throwError(() => makeAxiosError(503)));

      await expect(service.submitTimeOff(payload)).rejects.toThrow(ServiceUnavailableException);
      expect(httpService.post).toHaveBeenCalledTimes(2);
    });

    it('succeeds on retry after transient network error', async () => {
      const mockResponse = { hcmRequestId: 'hcm-xyz', status: 'APPROVED' as const, remainingBalance: 7 };
      httpService.post
        .mockReturnValueOnce(throwError(() => makeNetworkError()))
        .mockReturnValueOnce(of(makeAxiosResponse(mockResponse)));

      const result = await service.submitTimeOff(payload);

      expect(result.hcmRequestId).toBe('hcm-xyz');
      expect(httpService.post).toHaveBeenCalledTimes(2);
    });

    it('throws BadRequestException with message from HCM error body', async () => {
      httpService.post.mockReturnValue(
        throwError(() => makeAxiosError(409, { message: 'Duplicate request detected' })),
      );

      const err = await service.submitTimeOff(payload).catch((e) => e);
      expect(err.message).toContain('Duplicate request detected');
    });
  });

  // ---------------------------------------------------------------------------
  // cancelTimeOff
  // ---------------------------------------------------------------------------

  describe('cancelTimeOff', () => {
    it('sends DELETE request to correct endpoint', async () => {
      httpService.delete.mockReturnValue(of(makeAxiosResponse(null, 204)));

      await service.cancelTimeOff('hcm-req-123');

      expect(httpService.delete).toHaveBeenCalledWith(
        'http://mock-hcm:3001/api/time-off/hcm-req-123',
        expect.objectContaining({ headers: { 'x-api-key': 'test-key' } }),
      );
    });

    it('resolves without error on success', async () => {
      httpService.delete.mockReturnValue(of(makeAxiosResponse(null, 204)));

      await expect(service.cancelTimeOff('hcm-req-abc')).resolves.toBeUndefined();
    });

    it('retries on 503 and eventually throws ServiceUnavailableException', async () => {
      httpService.delete.mockReturnValue(throwError(() => makeAxiosError(503)));

      await expect(service.cancelTimeOff('hcm-req-123')).rejects.toThrow(ServiceUnavailableException);
      expect(httpService.delete).toHaveBeenCalledTimes(2);
    });

    it('throws BadRequestException on 404 (no retry)', async () => {
      httpService.delete.mockReturnValue(
        throwError(() => makeAxiosError(404, { message: 'Time-off record not found' })),
      );

      await expect(service.cancelTimeOff('nonexistent')).rejects.toThrow(BadRequestException);
      expect(httpService.delete).toHaveBeenCalledTimes(1);
    });

    it('succeeds on second attempt after transient network error', async () => {
      httpService.delete
        .mockReturnValueOnce(throwError(() => makeNetworkError()))
        .mockReturnValueOnce(of(makeAxiosResponse(null, 204)));

      await expect(service.cancelTimeOff('hcm-req-retry')).resolves.toBeUndefined();
      expect(httpService.delete).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // General retry behaviour
  // ---------------------------------------------------------------------------

  describe('Retry logic', () => {
    it('does not retry on 401 Unauthorized', async () => {
      httpService.get.mockReturnValue(
        throwError(() => makeAxiosError(401, { message: 'Unauthorized' })),
      );

      await expect(service.getBalance('emp-1', 'loc-1', 'VACATION')).rejects.toThrow(BadRequestException);
      expect(httpService.get).toHaveBeenCalledTimes(1);
    });

    it('does not retry on 403 Forbidden', async () => {
      httpService.get.mockReturnValue(
        throwError(() => makeAxiosError(403, { message: 'Forbidden' })),
      );

      await expect(service.getBalance('emp-1', 'loc-1', 'VACATION')).rejects.toThrow(BadRequestException);
      expect(httpService.get).toHaveBeenCalledTimes(1);
    });

    it('falls back to generic message when HCM error body is empty', async () => {
      httpService.get.mockReturnValue(
        throwError(() => makeAxiosError(422, {})),
      );

      const err = await service.getBalance('emp-1', 'loc-1', 'VACATION').catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toContain('HCM rejected: HTTP 422');
    });
  });
});
