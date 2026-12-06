'use strict';

const { createKit, pollUntil, periodEnd, TimeoutError, ClockFailedError } = require('./kit');
const { assertTestModeKey, assertNotLive, TestModeRequiredError } = require('./guard');
const { runScenario, listScenarios, ScenarioStepError } = require('./runner');
const { scenarios } = require('./scenarios');
const { MINUTE, HOUR, DAY, toUnix } = require('./time');

module.exports = {
  createKit,
  runScenario,
  listScenarios,
  scenarios,
  pollUntil,
  periodEnd,
  assertTestModeKey,
  assertNotLive,
  toUnix,
  MINUTE,
  HOUR,
  DAY,
  TestModeRequiredError,
  TimeoutError,
  ClockFailedError,
  ScenarioStepError,
};
