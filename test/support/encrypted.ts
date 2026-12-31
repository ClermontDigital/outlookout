// npm run test:encrypted: the same tests once more, with every mailbox encrypted. The key is a made-up one that nothing else uses.
process.env.OUTLOOKOUT_TEST_KEY ??= '0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-0W3G-E1R7-G4NS';
await import('./mailbox.ts');
export {}; // a module, so that it can wait
