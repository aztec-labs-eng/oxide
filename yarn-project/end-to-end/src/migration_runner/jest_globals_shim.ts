// The e2e test utilities import `expect` from `@jest/globals`, which throws outside a jest run. The runner maps that
// import to this module: jest's own standalone `expect` package, so a failed check in a reused utility still throws.
export { expect } from 'expect';
