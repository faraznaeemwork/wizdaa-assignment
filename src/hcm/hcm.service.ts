import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  BadRequestException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { AxiosError } from 'axios';
import {
  HcmBalanceResponse,
  HcmTimeOffSubmitPayload,
  HcmTimeOffSubmitResponse,
} from './hcm.types';

/**
 * HcmService wraps all outbound calls to the Human Capital Management system.
 *
 * Design principles:
 * - Never throw on network errors; wrap and surface meaningful exceptions.
 * - All methods include retry logic via axios-retry-style pattern.
 * - The caller (BalanceService / RequestService) decides how to handle HCM
 *   unavailability (degrade gracefully vs. block the action).
 */
@Injectable()
export class HcmService {
  private readonly logger = new Logger(HcmService.name);
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly retryAttempts: number;

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
  ) {
    this.baseUrl = this.config.get<string>('hcm.baseUrl') as string;
    this.apiKey = this.config.get<string>('hcm.apiKey') as string;
    this.timeoutMs = this.config.get<number>('hcm.timeoutMs') as number;
    this.retryAttempts = this.config.get<number>('hcm.retryAttempts') as number;
  }

  private get headers() {
    return { 'x-api-key': this.apiKey };
  }

  /**
   * Pull the current balance for a specific employee/location/leaveType from HCM.
   * Throws ServiceUnavailableException if HCM is unreachable after retries.
   */
  async getBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): Promise<HcmBalanceResponse> {
    const url = `${this.baseUrl}/api/balances/${employeeId}/${locationId}/${leaveType}`;
    return this.withRetry(async () => {
      const response = await firstValueFrom(
        this.http.get<HcmBalanceResponse>(url, {
          headers: this.headers,
          timeout: this.timeoutMs,
        }),
      );
      return response.data;
    }, `getBalance(${employeeId}, ${locationId}, ${leaveType})`);
  }

  /**
   * Submit a time-off request to HCM. HCM will validate balance and deduct.
   * Throws BadRequestException with HCM's reason on INSUFFICIENT_BALANCE errors.
   * Throws ServiceUnavailableException if HCM is unreachable.
   */
  async submitTimeOff(
    payload: HcmTimeOffSubmitPayload,
  ): Promise<HcmTimeOffSubmitResponse> {
    const url = `${this.baseUrl}/api/time-off`;
    return this.withRetry(
      async () => {
        const response = await firstValueFrom(
          this.http.post<HcmTimeOffSubmitResponse>(url, payload, {
            headers: this.headers,
            timeout: this.timeoutMs,
          }),
        );
        return response.data;
      },
      `submitTimeOff(${payload.employeeId})`,
      // Do NOT retry on 4xx — those are domain errors (insufficient balance etc.)
      false,
    );
  }

  /**
   * Cancel a previously approved time-off in HCM, restoring the balance.
   */
  async cancelTimeOff(hcmRequestId: string): Promise<void> {
    const url = `${this.baseUrl}/api/time-off/${hcmRequestId}`;
    await this.withRetry(async () => {
      await firstValueFrom(
        this.http.delete(url, {
          headers: this.headers,
          timeout: this.timeoutMs,
        }),
      );
    }, `cancelTimeOff(${hcmRequestId})`);
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async withRetry<T>(
    fn: () => Promise<T>,
    context: string,
    retryOn4xx = false,
  ): Promise<T> {
    let lastError: Error;
    for (let attempt = 1; attempt <= this.retryAttempts; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const axiosErr = err as AxiosError;
        const status = axiosErr.response?.status;

        // For 4xx, surface immediately as domain error (no retry by default)
        if (status && status >= 400 && status < 500 && !retryOn4xx) {
          const data: any = axiosErr.response?.data;
          const message =
            data?.message || data?.error || `HCM rejected: HTTP ${status}`;
          this.logger.warn(`${context} → HCM 4xx: ${message}`);
          throw new BadRequestException(`HCM error: ${message}`);
        }

        lastError = err as Error;
        this.logger.warn(
          `${context} attempt ${attempt}/${this.retryAttempts} failed: ${lastError.message}`,
        );

        if (attempt < this.retryAttempts) {
          await this.sleep(200 * attempt);
        }
      }
    }
    this.logger.error(`${context} failed after ${this.retryAttempts} attempts`);
    throw new ServiceUnavailableException(
      'HCM is currently unavailable. Please try again later.',
    );
  }

  private sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
