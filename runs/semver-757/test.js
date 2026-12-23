'use strict'

const t = require('tap')
const subset = require('../../ranges/subset.js')

t.equal(subset('^10.2.0-beta.2', '^10.2.0-beta.1'), true,
  '^10.2.0-beta.2 is a subset of ^10.2.0-beta.1')
