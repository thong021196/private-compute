import { assertSecurityConfig } from '@pc/core';

// Node.js runtime only (imported from instrumentation.ts): throws on missing production keys.
assertSecurityConfig();
