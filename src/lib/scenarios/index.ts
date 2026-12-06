import trialConverts = require('./trial-converts');
import trialCanceled = require('./trial-canceled');
import renewalFails = require('./renewal-fails');
import dispute = require('./dispute');
import type { ScenarioDefinition, ScenarioName } from '../types';

export const scenarios: Record<ScenarioName, ScenarioDefinition> = {
  'trial-converts': trialConverts,
  'trial-canceled': trialCanceled,
  'renewal-fails': renewalFails,
  dispute,
};
