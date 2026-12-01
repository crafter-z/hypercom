import { expect, test as base } from '@playwright/test';

const CONFIG_WARNING = /^\[(?:(?:useConfigPersistence|PopoutShell)\] Failed to load config|useAppInit\] (?:Failed to auto-save port (?:groups|meta)|Initialization failed|Failed to restore session snapshot)):/;

export { expect };

export const test = base.extend<{ expectConsoleError: (message: string) => void }>({
  expectConsoleError: [async ({ context }, use) => {
    const actual: string[] = [];
    const expected: string[] = [];
    context.on('weberror', error => actual.push(`pageerror: ${error.error().message}`));
    context.on('console', message => {
      // Only configuration/lifecycle warnings are fatal; other app warnings
      // are not part of this error contract. Console errors are always checked.
      const type = message.type();
      const firstLine = message.text().split('\n', 1)[0];
      if (type === 'error' || (type === 'warning' && CONFIG_WARNING.test(firstLine))) {
        actual.push(`console.${type}: ${firstLine}`);
      }
    });

    await use(message => expected.push(`console.error: ${message}`));

    // Match each declared failure once. Duplicates or other messages still fail,
    // as does an expected error that the test did not actually exercise.
    const unmatched = [...actual];
    for (const message of expected) {
      const index = unmatched.indexOf(message);
      expect.soft(index, `missing expected browser diagnostic: ${message}`).not.toBe(-1);
      if (index !== -1) unmatched.splice(index, 1);
    }
    expect(unmatched, 'unexpected browser diagnostics').toEqual([]);
  }, { auto: true }],
});
