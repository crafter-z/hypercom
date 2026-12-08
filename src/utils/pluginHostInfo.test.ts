import { expect, it } from 'vitest';
import { PLUGIN_HOST_INFO } from './pluginHostInfo';
it('advertises managed shell capabilities', () => {
  expect(PLUGIN_HOST_INFO.features).toMatchObject({
    shellPackageScope: true, shellStdinPipe: true, shellProcessTree: true,
  });
});
