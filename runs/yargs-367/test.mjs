/* global describe, it */

import assert from 'node:assert'
import parser from '../build/lib/index.js'

describe('short option with = and empty value', function () {
  it('should set the option and its alias to an empty string for "-o="', function () {
    const argv = parser(['-o='], {
      alias: {o: ['opt']}
    })

    assert.strictEqual(argv.o, '')
  })
})
