// The unit suite and its CLI subprocesses must never open Chrome on the machine.
import { chromium } from 'playwright-core';
Object.defineProperty(chromium, 'launch', {
  value() {
    throw Error('A unit test attempted a real browser launch');
  },
  writable: false,
});
const flag = '--import=' + import.meta.url;
if (!(process.env.NODE_OPTIONS ?? '').includes(flag))
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, flag]
    .filter(Boolean)
    .join(' ');
