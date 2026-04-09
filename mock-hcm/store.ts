import { v4 as uuidv4 } from 'uuid';

export interface HcmBalance {
  employeeId: string;
  locationId: string;
  leaveType: string;
  totalDays: number;
  usedDays: number;
}

export interface HcmTimeOffRecord {
  hcmRequestId: string;
  employeeId: string;
  locationId: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  daysRequested: number;
  note?: string;
  createdAt: string;
}

export interface MockConfig {
  /** When true, all non-admin API calls return 503 */
  simulateOutage: boolean;
  /** When true, balance checks always fail with insufficient balance */
  alwaysInsufficientBalance: boolean;
}

/**
 * In-memory store for the mock HCM server.
 * Thread-safe for single-process use (fine for tests).
 */
export class HcmStore {
  private balances = new Map<string, HcmBalance>();
  private timeOffRecords = new Map<string, HcmTimeOffRecord>();
  public config: MockConfig = {
    simulateOutage: false,
    alwaysInsufficientBalance: false,
  };

  private key(employeeId: string, locationId: string, leaveType: string) {
    return `${employeeId}::${locationId}::${leaveType}`;
  }

  // ---------------------------------------------------------------------------
  // Balance operations
  // ---------------------------------------------------------------------------

  setBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
    totalDays: number,
    usedDays = 0,
  ): HcmBalance {
    const k = this.key(employeeId, locationId, leaveType);
    const balance: HcmBalance = {
      employeeId,
      locationId,
      leaveType,
      totalDays,
      usedDays,
    };
    this.balances.set(k, balance);
    return balance;
  }

  getBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): HcmBalance | undefined {
    return this.balances.get(this.key(employeeId, locationId, leaveType));
  }

  getAllBalances(): HcmBalance[] {
    return Array.from(this.balances.values());
  }

  /**
   * Add bonus days (e.g., work anniversary refresh).
   */
  addBonusDays(
    employeeId: string,
    locationId: string,
    leaveType: string,
    bonusDays: number,
  ): HcmBalance | null {
    const k = this.key(employeeId, locationId, leaveType);
    const balance = this.balances.get(k);
    if (!balance) return null;
    balance.totalDays = parseFloat((balance.totalDays + bonusDays).toFixed(4));
    return balance;
  }

  // ---------------------------------------------------------------------------
  // Time-off operations
  // ---------------------------------------------------------------------------

  submitTimeOff(record: Omit<HcmTimeOffRecord, 'hcmRequestId' | 'createdAt'>): {
    hcmRequestId: string;
    remainingBalance: number;
  } | { error: string; code: string } {
    const balance = this.getBalance(
      record.employeeId,
      record.locationId,
      record.leaveType,
    );

    if (!balance) {
      return { error: `No balance found for ${record.employeeId}/${record.locationId}/${record.leaveType}`, code: 'INVALID_DIMENSION' };
    }

    if (this.config.alwaysInsufficientBalance) {
      return { error: 'Insufficient balance (simulated)', code: 'INSUFFICIENT_BALANCE' };
    }

    const available = balance.totalDays - balance.usedDays;
    if (available < record.daysRequested) {
      return {
        error: `Insufficient balance. Available: ${available}, requested: ${record.daysRequested}`,
        code: 'INSUFFICIENT_BALANCE',
      };
    }

    balance.usedDays = parseFloat((balance.usedDays + record.daysRequested).toFixed(4));

    const hcmRequestId = uuidv4();
    this.timeOffRecords.set(hcmRequestId, {
      ...record,
      hcmRequestId,
      createdAt: new Date().toISOString(),
    });

    return {
      hcmRequestId,
      remainingBalance: balance.totalDays - balance.usedDays,
    };
  }

  cancelTimeOff(hcmRequestId: string): boolean {
    const record = this.timeOffRecords.get(hcmRequestId);
    if (!record) return false;

    const balance = this.getBalance(
      record.employeeId,
      record.locationId,
      record.leaveType,
    );

    if (balance) {
      balance.usedDays = parseFloat(
        Math.max(0, balance.usedDays - record.daysRequested).toFixed(4),
      );
    }

    this.timeOffRecords.delete(hcmRequestId);
    return true;
  }

  getAllTimeOffRecords(): HcmTimeOffRecord[] {
    return Array.from(this.timeOffRecords.values());
  }

  // ---------------------------------------------------------------------------
  // Reset (for test isolation)
  // ---------------------------------------------------------------------------

  reset() {
    this.balances.clear();
    this.timeOffRecords.clear();
    this.config = { simulateOutage: false, alwaysInsufficientBalance: false };
  }
}

// Singleton store instance shared across the mock server
export const store = new HcmStore();
