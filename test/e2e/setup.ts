/**
 * E2E global setup: starts the mock HCM server before all test suites.
 */
import * as http from 'http';
import { app } from '../../mock-hcm/server';

declare global {
  var __mockHcmServer__: http.Server;
}

export default async function globalSetup() {
  const port = parseInt(process.env.HCM_MOCK_PORT || '3001', 10);

  await new Promise<void>((resolve, reject) => {
    const server = app.listen(port, () => {
      console.log(`[E2E Setup] Mock HCM started on port ${port}`);
      resolve();
    });
    server.on('error', reject);
    globalThis.__mockHcmServer__ = server;
  });
}
