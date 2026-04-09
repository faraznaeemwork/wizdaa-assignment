export default () => ({
  port: parseInt(process.env.PORT ?? '3000', 10) || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',
  database: {
    path: process.env.DB_PATH || './time_off.db',
  },
  hcm: {
    baseUrl: process.env.HCM_BASE_URL || 'http://localhost:3001',
    apiKey: process.env.HCM_API_KEY || 'mock-api-key',
    timeoutMs: parseInt(process.env.HCM_TIMEOUT_MS ?? '5000', 10) || 5000,
    retryAttempts: parseInt(process.env.HCM_RETRY_ATTEMPTS ?? '3', 10) || 3,
  },
});
