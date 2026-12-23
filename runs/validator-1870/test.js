import assert from 'assert';
import validator from '../src/index';

describe('toString', () => {
  it('should refer to the actual implementation from lib/util/toString', () => {
    assert.strictEqual(validator.toString('test'), 'test');
  });
});
