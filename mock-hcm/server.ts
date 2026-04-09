/**
 * Mock HCM Server
 *
 * A standalone Express server that simulates a Human Capital Management system.
 * Runs on port 3001 (configurable via HCM_MOCK_PORT env var).
 *
 * Endpoints:
 *   GET  /api/balances/:employeeId/:locationId/:leaveType  → get balance
 *   POST /api/time-off                                     → submit time-off
 *   DELETE /api/time-off/:hcmRequestId                     → cancel time-off
 *   POST /api/batch-push                                    → push all balances to webhook URL
 *
 * Admin endpoints (for test control):
 *   POST   /admin/balances                                  → set a balance
 *   POST   /admin/balances/bonus                            → add bonus days (work anniversary)
 *   GET    /admin/balances                                  → list all balances
 *   GET    /admin/time-off                                  → list all time-off records
 *   POST   /admin/config                                    → toggle outage / always-fail modes
 *   POST   /admin/reset                                     → reset all state
 */

import * as express from 'express';
import { Request, Response, NextFunction } from 'express';
import * as bodyParser from 'body-parser';
import axios from 'axios';
import { store } from './store';

const app = express();
app.use(bodyParser.json());

const PORT = parseInt(process.env.HCM_MOCK_PORT || '3001', 10);

// ---------------------------------------------------------------------------
// Middleware: simulate outage
// ---------------------------------------------------------------------------
app.use((req: Request, res: Response, next: NextFunction) => {
  if (store.config.simulateOutage && !req.path.startsWith('/admin')) {
    return res.status(503).json({ error: 'HCM is currently unavailable (simulated outage)' });
  }
  next();
});

// ---------------------------------------------------------------------------
// API: Balance
// ---------------------------------------------------------------------------

app.get(
  '/api/balances/:employeeId/:locationId/:leaveType',
  (req: Request, res: Response) => {
    const { employeeId, locationId, leaveType } = req.params;
    const balance = store.getBalance(employeeId, locationId, leaveType);

    if (!balance) {
      return res.status(404).json({
        error: `Balance not found for ${employeeId}/${locationId}/${leaveType}`,
        code: 'NOT_FOUND',
      });
    }

    return res.json({
      employeeId: balance.employeeId,
      locationId: balance.locationId,
      leaveType: balance.leaveType,
      totalDays: balance.totalDays,
      usedDays: balance.usedDays,
      availableDays: balance.totalDays - balance.usedDays,
    });
  },
);

// ---------------------------------------------------------------------------
// API: Time-Off Submit
// ---------------------------------------------------------------------------

app.post('/api/time-off', (req: Request, res: Response) => {
  const { employeeId, locationId, leaveType, startDate, endDate, daysRequested, note } =
    req.body;

  if (!employeeId || !locationId || !leaveType || !startDate || !endDate || daysRequested == null) {
    return res.status(400).json({ error: 'Missing required fields', code: 'VALIDATION_ERROR' });
  }

  const result = store.submitTimeOff({
    employeeId,
    locationId,
    leaveType,
    startDate,
    endDate,
    daysRequested: Number(daysRequested),
    note,
  });

  if ('error' in result) {
    const status = result.code === 'INSUFFICIENT_BALANCE' ? 422 : 400;
    return res.status(status).json(result);
  }

  return res.status(201).json({
    hcmRequestId: result.hcmRequestId,
    status: 'APPROVED',
    remainingBalance: result.remainingBalance,
  });
});

// ---------------------------------------------------------------------------
// API: Time-Off Cancel
// ---------------------------------------------------------------------------

app.delete('/api/time-off/:hcmRequestId', (req: Request, res: Response) => {
  const { hcmRequestId } = req.params;
  const cancelled = store.cancelTimeOff(hcmRequestId);

  if (!cancelled) {
    return res.status(404).json({ error: `Request ${hcmRequestId} not found`, code: 'NOT_FOUND' });
  }

  return res.status(204).send();
});

// ---------------------------------------------------------------------------
// API: Batch Push — sends all balances to ExampleHR webhook
// ---------------------------------------------------------------------------

app.post('/api/batch-push', async (req: Request, res: Response) => {
  const { webhookUrl } = req.body;

  if (!webhookUrl) {
    return res.status(400).json({ error: 'webhookUrl is required' });
  }

  const entries = store.getAllBalances().map((b) => ({
    employeeId: b.employeeId,
    locationId: b.locationId,
    leaveType: b.leaveType,
    totalDays: b.totalDays,
    usedDays: b.usedDays,
  }));

  const payload = {
    entries,
    generatedAt: new Date().toISOString(),
    source: 'MockHCM',
  };

  try {
    await axios.post(webhookUrl, payload, { timeout: 5000 });
    return res.json({ success: true, entriesSent: entries.length });
  } catch (err) {
    return res.status(502).json({
      error: 'Failed to push batch to webhook URL',
      details: (err as Error).message,
    });
  }
});

// ---------------------------------------------------------------------------
// Admin: Control endpoints
// ---------------------------------------------------------------------------

app.post('/admin/balances', (req: Request, res: Response) => {
  const { employeeId, locationId, leaveType, totalDays, usedDays } = req.body;
  if (!employeeId || !locationId || !leaveType || totalDays == null) {
    return res.status(400).json({ error: 'employeeId, locationId, leaveType, totalDays are required' });
  }
  const balance = store.setBalance(
    employeeId,
    locationId,
    leaveType,
    Number(totalDays),
    Number(usedDays || 0),
  );
  return res.status(201).json(balance);
});

app.post('/admin/balances/bonus', (req: Request, res: Response) => {
  const { employeeId, locationId, leaveType, bonusDays } = req.body;
  if (!employeeId || !locationId || !leaveType || bonusDays == null) {
    return res.status(400).json({ error: 'employeeId, locationId, leaveType, bonusDays are required' });
  }
  const balance = store.addBonusDays(employeeId, locationId, leaveType, Number(bonusDays));
  if (!balance) {
    return res.status(404).json({ error: 'Balance not found — set it first' });
  }
  return res.json(balance);
});

app.get('/admin/balances', (_req: Request, res: Response) => {
  return res.json(store.getAllBalances());
});

app.get('/admin/time-off', (_req: Request, res: Response) => {
  return res.json(store.getAllTimeOffRecords());
});

app.post('/admin/config', (req: Request, res: Response) => {
  const { simulateOutage, alwaysInsufficientBalance } = req.body;
  if (simulateOutage !== undefined) store.config.simulateOutage = Boolean(simulateOutage);
  if (alwaysInsufficientBalance !== undefined)
    store.config.alwaysInsufficientBalance = Boolean(alwaysInsufficientBalance);
  return res.json(store.config);
});

app.post('/admin/reset', (_req: Request, res: Response) => {
  store.reset();
  return res.json({ success: true });
});

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'MockHCM' });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`[MockHCM] Running on http://localhost:${PORT}`);
  });
}

export { app };
