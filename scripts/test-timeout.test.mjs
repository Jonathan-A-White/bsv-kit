// A sound test that does real key and signature work takes many times longer on a busy host, so vitest's
// default of 5 s a test refused stories that never touched it (mw-v9tak9y).
import { describe, expect, it } from 'vitest';

describe("the time a test gets when it sets none of its own", () => {
  it('is 30 s, not the default 5 s', ({ task }) => {
    expect(task.timeout).toBe(30_000);
  });
});
