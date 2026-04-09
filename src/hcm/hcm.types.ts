export interface HcmBalanceResponse {
  employeeId: string;
  locationId: string;
  leaveType: string;
  totalDays: number;
  usedDays: number;
  availableDays: number;
}

export interface HcmTimeOffSubmitPayload {
  employeeId: string;
  locationId: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  daysRequested: number;
  note?: string;
}

export interface HcmTimeOffSubmitResponse {
  hcmRequestId: string;
  status: 'APPROVED' | 'PENDING';
  remainingBalance: number;
}

export interface HcmBatchEntry {
  employeeId: string;
  locationId: string;
  leaveType: string;
  totalDays: number;
  usedDays: number;
}

export interface HcmBatchSyncPayload {
  entries: HcmBatchEntry[];
  generatedAt: string;
  source: string;
}

export interface HcmErrorResponse {
  code: string;
  message: string;
}
