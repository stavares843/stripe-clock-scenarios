#!/usr/bin/env node
'use strict';

require('../lib/cli')
  .main(process.argv.slice(2))
  .then((code) => {
    // After an interrupt, a timer from an abandoned poll can still be
    // pending; exit now instead of waiting for it.
    if (code === 130) process.exit(code);
    process.exitCode = code;
  });
