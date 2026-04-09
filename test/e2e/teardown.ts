export default async function globalTeardown() {
  if (globalThis.__mockHcmServer__) {
    await new Promise<void>((resolve, reject) =>
      globalThis.__mockHcmServer__.close((err) => (err ? reject(err) : resolve())),
    );
    console.log('[E2E Teardown] Mock HCM server stopped');
  }
}
