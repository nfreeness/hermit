import type { Page } from '@playwright/test';

/**
 * Present the connection as an older server without the `session_tail`
 * capability, so specs that mock `/api/sessions/:id` keep covering the HTTP
 * page/delta path instead of the real sandbox tail replacing their synthetic
 * transcript. Tail-enabled behavior is covered by the session-tail specs.
 */
export async function disableTailCapability(page: Page): Promise<void> {
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const text = typeof message === 'string' ? message : message.toString('utf8');
      try {
        const frame = JSON.parse(text);
        if (frame?.type === 'hello' && Array.isArray(frame.capabilities)) {
          frame.capabilities = frame.capabilities.filter((capability: unknown) => capability !== 'session_tail');
          ws.send(JSON.stringify(frame));
          return;
        }
      } catch {
        /* forward as-is */
      }
      ws.send(message);
    });
  });
}
