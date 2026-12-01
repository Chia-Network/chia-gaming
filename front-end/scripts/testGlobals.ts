// Runs before the test framework and testSetup.ts. jsdom-environment suites
// lack these Node globals, which the WASM glue loaded by testSetup.ts needs.
import { TextDecoder, TextEncoder } from 'node:util';

Object.assign(globalThis, { TextDecoder, TextEncoder });
