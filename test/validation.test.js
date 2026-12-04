import assert from 'assert';
import validator from '../src/index';
import createValidationScheduler from '../src/lib/createValidationScheduler';
import createValidationField from '../src/lib/createValidationField';
import validateFields from '../src/lib/validateFields';
import isEmail from '../src/lib/isEmail';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });

  return { promise, resolve, reject };
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('Validation scheduling', () => {
  it('exports the validation orchestration helpers', () => {
    assert.strictEqual(typeof validator.createValidationScheduler, 'function');
    assert.strictEqual(typeof validator.createValidationField, 'function');
    assert.strictEqual(typeof validator.validateFields, 'function');
  });

  it('runs asynchronous tasks with fixed concurrency', () => {
    const scheduler = createValidationScheduler({ concurrency: 2 });
    let running = 0;
    let maxRunning = 0;

    const tasks = [1, 2, 3, 4, 5].map(index => scheduler.schedule(`task-${index}`, () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);

      return delay(20).then(() => {
        running -= 1;
        return index;
      });
    }).promise);

    return Promise.all(tasks).then((results) => {
      assert.deepStrictEqual(results, [1, 2, 3, 4, 5]);
      assert.strictEqual(maxRunning, 2);
    });
  });

  it('merges concurrent duplicate tasks and reuses completed results', () => {
    const scheduler = createValidationScheduler({ concurrency: 1 });
    const gate = deferred();
    let calls = 0;

    const task = () => {
      calls += 1;
      return gate.promise;
    };

    const first = scheduler.schedule('email:foo@bar.com', task);
    const second = scheduler.schedule('email:foo@bar.com', task);

    assert.strictEqual(calls, 1);
    gate.resolve({ valid: true });

    return Promise.all([first.promise, second.promise]).then((results) => {
      assert.deepStrictEqual(results, [{ valid: true }, { valid: true }]);
      assert.strictEqual(calls, 1);

      const cached = scheduler.schedule('email:foo@bar.com', () => {
        calls += 1;
        return { valid: false };
      });

      return cached.promise.then((result) => {
        assert.deepStrictEqual(result, { valid: true });
        assert.strictEqual(calls, 1);
        assert.strictEqual(scheduler.stats().cacheHits, 1);
      });
    });
  });

  it('enforces a task budget without rejecting duplicate work', () => {
    const scheduler = createValidationScheduler({ concurrency: 1, budget: 2 });
    const firstGate = deferred();
    const secondGate = deferred();
    const first = scheduler.schedule('first', () => firstGate.promise);
    const second = scheduler.schedule('second', () => secondGate.promise);
    const secondDuplicate = scheduler.schedule('second', () => secondGate.promise);
    const rejected = scheduler.schedule('third', () => Promise.resolve('third')).promise.then(
      () => null,
      error => error
    );

    firstGate.resolve('first');
    secondGate.resolve('second');

    return Promise.all([first.promise, second.promise, secondDuplicate.promise, rejected])
      .then((results) => {
        assert.strictEqual(results[3].code, 'VALIDATION_BUDGET_EXCEEDED');
      });
  });

  it('cancels queued and running work and frees the concurrency slot', () => {
    const scheduler = createValidationScheduler({ concurrency: 1 });
    let aborted = false;
    const slow = scheduler.schedule('slow', ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    }));
    const next = scheduler.schedule('next', () => 'next');
    const cancelled = slow.promise.then(
      () => null,
      error => error
    );

    assert.strictEqual(scheduler.cancel('slow'), true);

    return Promise.all([cancelled, next.promise]).then((results) => {
      assert.strictEqual(results[0].code, 'VALIDATION_CANCELLED');
      assert.strictEqual(results[1], 'next');
      assert.strictEqual(aborted, true);
    });
  });

  it('retries transient failures but not definitive failures', () => {
    const scheduler = createValidationScheduler({ concurrency: 1, retries: 2 });
    let transientCalls = 0;

    const transient = scheduler.schedule('transient', () => {
      transientCalls += 1;
      if (transientCalls < 3) {
        const error = new Error('temporarily unavailable');
        error.retryable = true;
        throw error;
      }
      return 'recovered';
    });

    return transient.promise.then((result) => {
      assert.strictEqual(result, 'recovered');
      assert.strictEqual(transientCalls, 3);

      let definitiveCalls = 0;
      const definitive = scheduler.schedule('definitive', () => {
        definitiveCalls += 1;
        const error = new Error('conflict');
        error.retryable = false;
        error.status = 409;
        throw error;
      });

      return definitive.promise.then(
        () => assert.fail('definitive failures must reject'),
        (error) => {
          assert.strictEqual(error.status, 409);
          assert.strictEqual(definitiveCalls, 1);
        }
      );
    });
  });
});

describe('Validation fields', () => {
  it('validates one field and value at a time and caches conclusions by value', () => {
    const scheduler = createValidationScheduler({ concurrency: 2, retries: 0 });
    let lookups = 0;
    const field = createValidationField({
      name: 'email',
      scheduler,
      value: 'old@example.com',
      rules: [
        { name: 'format', validate: value => isEmail(value) },
        {
          name: 'unique',
          validate: (value) => {
            lookups += 1;
            return Promise.resolve({
              valid: value !== 'old@example.com',
              message: 'Email is already registered',
            });
          },
        },
      ],
    });

    const first = field.validate();
    const duplicate = field.validate();

    return first.then((state) => {
      assert.strictEqual(state.status, 'invalid');
      assert.strictEqual(lookups, 1);

      return duplicate.then((duplicateState) => {
        assert.strictEqual(duplicateState.status, 'invalid');
        assert.strictEqual(lookups, 1);

        field.setValue('new@example.com');
        return field.validate().then((newState) => {
          assert.strictEqual(newState.status, 'valid');
          assert.strictEqual(lookups, 2);

          field.setValue('old@example.com');
          return field.validate().then((oldState) => {
            assert.strictEqual(oldState.status, 'invalid');
            assert.strictEqual(lookups, 2);
          });
        });
      });
    });
  });

  it('ignores late results after the field value changes', () => {
    const scheduler = createValidationScheduler({ concurrency: 2, retries: 0 });
    const gates = {
      'old@example.com': deferred(),
      'new@example.com': deferred(),
    };
    const states = [];
    const field = createValidationField({
      name: 'email',
      scheduler,
      value: 'old@example.com',
      rules: [{
        name: 'unique',
        validate: value => gates[value].promise,
      }],
    });
    field.subscribe(state => states.push(state));

    const oldValidation = field.validate();
    field.setValue('new@example.com');
    const newValidation = field.validate();

    gates['new@example.com'].resolve({ valid: false, message: 'new is taken' });

    return newValidation.then((newState) => {
      assert.strictEqual(newState.value, 'new@example.com');
      assert.strictEqual(newState.status, 'invalid');

      gates['old@example.com'].resolve({ valid: true });

      return oldValidation.then(() => delay(0)).then(() => {
        const current = field.getState();
        assert.strictEqual(current.value, 'new@example.com');
        assert.strictEqual(current.status, 'invalid');
        assert.strictEqual(states[states.length - 1].value, 'new@example.com');
        assert.strictEqual(states[states.length - 1].status, 'invalid');
      });
    });
  });

  it('shares in-flight and cached conclusions across field instances', () => {
    const scheduler = createValidationScheduler({ concurrency: 2, retries: 0 });
    const gate = deferred();
    let lookups = 0;
    const rules = [
      { name: 'format', validate: value => isEmail(value) },
      {
        name: 'unique',
        validate: () => {
          lookups += 1;
          return gate.promise.then(() => ({ valid: false, message: 'already registered' }));
        },
      },
    ];
    const registration = createValidationField({
      name: 'email',
      scheduler,
      value: 'shared@example.com',
      rules,
    });
    const profile = createValidationField({
      name: 'email',
      scheduler,
      value: 'shared@example.com',
      rules,
    });

    const registrationValidation = registration.validate();
    const profileValidation = profile.validate();

    return delay(0).then(() => {
      assert.strictEqual(lookups, 1);
      gate.resolve();

      return Promise.all([registrationValidation, profileValidation]).then((states) => {
        assert.strictEqual(states[0].status, 'invalid');
        assert.strictEqual(states[1].status, 'invalid');
        assert.strictEqual(lookups, 1);

        const remounted = createValidationField({
          name: 'email',
          scheduler,
          value: 'shared@example.com',
          rules,
        });
        return remounted.validate().then((state) => {
          assert.strictEqual(state.status, 'invalid');
          assert.strictEqual(lookups, 1);
        });
      });
    });
  });

  it('aborts in-flight work when a field is destroyed', () => {
    const scheduler = createValidationScheduler({ concurrency: 1, retries: 0 });
    let aborted = false;
    const states = [];
    const field = createValidationField({
      name: 'phone',
      scheduler,
      value: '13800000000',
      rules: [{
        name: 'unique',
        validate: (value, task) => new Promise((resolve, reject) => {
          task.signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
      }],
    });
    field.subscribe(state => states.push(state));
    const validation = field.validate();

    field.destroy();
    return validation.then(() => delay(0)).then(() => {
      assert.strictEqual(aborted, true);
      assert.strictEqual(states[states.length - 1].status, 'pending');
      assert.strictEqual(field.getState().status, 'cancelled');
    });
  });

  it('lets fields settle independently during a batch validation', () => {
    const scheduler = createValidationScheduler({ concurrency: 2, retries: 0 });
    const slowGate = deferred();
    const slow = createValidationField({
      name: 'phone',
      scheduler,
      value: '13800000000',
      rules: [{
        name: 'unique',
        validate: () => slowGate.promise,
      }],
    });
    const fast = createValidationField({
      name: 'email',
      scheduler,
      value: 'new@example.com',
      rules: [{
        name: 'format',
        validate: value => isEmail(value),
      }],
    });

    const batch = validateFields([slow, fast]);

    return delay(0).then(() => {
      assert.strictEqual(fast.getState().status, 'valid');
      assert.strictEqual(slow.getState().status, 'pending');

      slowGate.resolve({ valid: true });
      return batch.then((results) => {
        assert.strictEqual(results[0].status, 'valid');
        assert.strictEqual(results[1].status, 'valid');
      });
    });
  });
});
