'use strict';

const scenarios = {
  'trial-converts': require('./trial-converts'),
  'trial-canceled': require('./trial-canceled'),
  'renewal-fails': require('./renewal-fails'),
  dispute: require('./dispute'),
};

module.exports = { scenarios };
