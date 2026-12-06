#!/usr/bin/env node
import { main } from '../lib/cli';

main(process.argv.slice(2)).then((code) => {
  // After an interrupt, a timer from an abandoned poll can still be pending; exit now instead of waiting.
  if (code === 130) process.exit(code);
  process.exitCode = code;
});
