import assert from 'assert';
import validator from '../src/index';

describe('repro-2383 isSlug with dots', () => {
  it('should treat dots consistently in isSlug', () => {
    assert.strictEqual(validator.isSlug('slug.is.cool'), false);
  });
});
