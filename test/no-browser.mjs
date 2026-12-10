// The unit suite and its CLI subprocesses must never open Chrome on the machine.
import { chromium } from 'playwright-core';
// Guard every Chromium startup/attachment API, including future fixture edits.
for (const method of [
  'launch',
  'launchPersistentContext',
  'launchServer',
  'connect',
  'connectOverCDP',
]) {
  Object.defineProperty(chromium, method, {
    value() {
      throw Error('A unit test attempted a real browser operation');
    },
    writable: false,
  });
}
const flag = '--import=' + import.meta.url;
if (!(process.env.NODE_OPTIONS ?? '').includes(flag))
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, flag]
    .filter(Boolean)
    .join(' ');
