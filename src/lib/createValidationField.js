import createValidationScheduler from './createValidationScheduler';

let generatedFieldNames = 0;

function createFieldError(name, code, message) {
  const error = new Error(message);
  error.name = name;
  error.code = code;
  return error;
}

function cancelledError(field) {
  return createFieldError(
    'ValidationCancelledError',
    'VALIDATION_CANCELLED',
    `Validation for field "${field}" was cancelled`
  );
}

function valueKey(value) {
  if (typeof value === 'string') {
    return `string:${value}`;
  }
  if (typeof value === 'number') {
    if (value === 0 && 1 / value === -Infinity) {
      return 'number:-0';
    }
    return `number:${String(value)}`;
  }
  if (typeof value === 'boolean') {
    return `boolean:${value}`;
  }
  if (value === null) {
    return 'null';
  }
  if (value === undefined) {
    return 'undefined';
  }
  if (typeof value === 'object') {
    try {
      return `object:${JSON.stringify(value)}`;
    } catch (error) {
      return `object:${Object.prototype.toString.call(value)}`;
    }
  }

  return `${typeof value}:${String(value)}`;
}

function ruleName(rule, index) {
  return rule.name || rule.id || `rule_${index}`;
}

function ruleCacheKey(fieldKey, currentValueKey, rule, index) {
  return JSON.stringify([
    fieldKey,
    currentValueKey,
    rule.key || rule.name || rule.id || index,
  ]);
}

function normalizeRule(rule, index) {
  if (typeof rule === 'function') {
    return {
      name: rule.name || `rule_${index}`,
      validate: rule,
      cache: true,
    };
  }

  if (!rule || typeof rule !== 'object' || typeof rule.validate !== 'function') {
    throw new TypeError('rules must be functions or objects with a validate function');
  }

  return {
    name: ruleName(rule, index),
    validate: rule.validate,
    cache: rule.cache,
  };
}

function ruleResult(rule, result) {
  let valid;
  let message;
  let details;

  if (result && typeof result === 'object' && typeof result.valid === 'boolean') {
    valid = result.valid;
    message = result.message || result.reason;
    details = result.details || result.meta;
  } else if (result && typeof result === 'object' && (result.error || result.errors)) {
    valid = false;
    message = result.message || result.reason;
    details = result.error || result.errors;
  } else {
    valid = Boolean(result);
    message = valid ? undefined : `${rule.name} validation failed`;
  }

  return {
    rule: rule.name,
    valid,
    result,
    message: message || (valid ? undefined : `${rule.name} validation failed`),
    details,
  };
}

function cachedState(field, state, generation) {
  return Object.assign({}, state, {
    name: field.name,
    generation,
    errors: state.errors.slice(),
    results: state.results.slice(),
  });
}

export default function createValidationField(options = {}) {
  generatedFieldNames += 1;

  const name = options.name || `field_${generatedFieldNames}`;
  const fieldKey = options.key || name;
  const scheduler = options.scheduler || createValidationScheduler(options.schedulerOptions);
  const rules = (options.rules || []).map(normalizeRule);
  const shortCircuit = options.shortCircuit !== false;
  const cacheEnabled = options.cache !== false && rules.every(rule => rule.cache !== false);
  const listeners = [];
  const cache = new Map();
  const activeByValue = new Map();
  const cacheSize = options.cacheSize === undefined ? Infinity : options.cacheSize;

  if (typeof scheduler.schedule !== 'function') {
    throw new TypeError('scheduler must provide a schedule function');
  }
  if (cacheSize !== Infinity
    && (typeof cacheSize !== 'number' || !isFinite(cacheSize) || cacheSize < 1
      || Math.floor(cacheSize) !== cacheSize)) {
    throw new TypeError('cacheSize must be a positive integer or Infinity');
  }

  let currentValue = options.value;
  let generation = 0;
  let destroyed = false;
  let state = {
    name,
    value: currentValue,
    status: 'idle',
    valid: undefined,
    errors: [],
    results: [],
    error: null,
    generation,
  };

  function getState() {
    return Object.assign({}, state, {
      errors: state.errors.slice(),
      results: state.results.slice(),
    });
  }

  function emit() {
    const snapshot = getState();
    listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch (error) {
        // A rendering callback must not break validation state updates.
      }
    });
  }

  function setState(next, expectedGeneration) {
    if (destroyed || expectedGeneration !== generation) {
      return false;
    }

    state = Object.assign({}, next, {
      name,
      value: currentValue,
      generation,
    });
    emit();
    return true;
  }

  function trimCache() {
    if (cacheSize === Infinity) {
      return;
    }

    while (cache.size > cacheSize) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
  }

  function deleteActive(run) {
    const key = valueKey(run.value);
    const active = activeByValue.get(key);
    if (active === run) {
      activeByValue.delete(key);
    }
  }

  function staleResult(run, status) {
    return {
      name,
      value: run.value,
      status: status || 'stale',
      valid: undefined,
      errors: [],
      results: [],
      error: null,
      generation: run.generation,
    };
  }

  function finishRun(run, outcome, error) {
    deleteActive(run);

    if (run.canceled) {
      if (run.generation === generation && state.status === 'pending') {
        setState({
          status: 'cancelled',
          valid: undefined,
          errors: [],
          results: [],
          error: null,
        }, run.generation);
      }
      return staleResult(run, 'cancelled');
    }

    if (run.generation !== generation) {
      return staleResult(run);
    }

    if (error && error.code === 'VALIDATION_CANCELLED') {
      setState({
        status: 'cancelled',
        valid: undefined,
        errors: [],
        results: [],
        error: null,
      }, run.generation);
      return staleResult(run, 'cancelled');
    }

    if (error) {
      setState({
        status: 'error',
        valid: false,
        errors: [],
        results: [],
        error,
      }, run.generation);
      return getState();
    }

    const nextState = {
      status: outcome.valid ? 'valid' : 'invalid',
      valid: outcome.valid,
      errors: outcome.errors,
      results: outcome.results,
      error: null,
    };

    if (cacheEnabled) {
      cache.set(valueKey(run.value), {
        status: nextState.status,
        valid: nextState.valid,
        errors: nextState.errors.slice(),
        results: nextState.results.slice(),
        error: null,
      });
      trimCache();
    }

    setState(nextState, run.generation);
    return getState();
  }

  function executeRule(run, rule, index) {
    if (run.canceled || run.generation !== generation) {
      return Promise.reject(cancelledError(name));
    }

    const key = ruleCacheKey(fieldKey, valueKey(run.value), rule, index);
    const handle = scheduler.schedule(key, task => rule.validate(run.value, {
      field: name,
      signal: task.signal,
      attempt: task.attempt,
    }), {
      cache: rule.cache !== false,
    });
    run.handles.push(handle);

    return handle.promise.then((result) => {
      if (run.canceled || run.generation !== generation) {
        throw cancelledError(name);
      }

      const normalized = ruleResult(rule, result);
      run.results.push(normalized);
      if (!normalized.valid) {
        run.errors.push({
          rule: normalized.rule,
          message: normalized.message,
          details: normalized.details,
          result: normalized.result,
        });
      }

      return normalized.valid || !shortCircuit;
    });
  }

  function executeRules(run, index) {
    if (index >= rules.length) {
      return Promise.resolve({
        valid: run.errors.length === 0,
        errors: run.errors,
        results: run.results,
      });
    }

    return executeRule(run, rules[index], index).then((shouldContinue) => {
      if (!shouldContinue) {
        return {
          valid: false,
          errors: run.errors,
          results: run.results,
        };
      }

      return executeRules(run, index + 1);
    });
  }

  function cancelRun(run) {
    if (!run || run.canceled) {
      return false;
    }

    run.canceled = true;
    run.handles.forEach((handle) => {
      handle.cancel();
    });
    deleteActive(run);
    return true;
  }

  function startValidation() {
    const run = {
      value: currentValue,
      generation,
      canceled: false,
      handles: [],
      errors: [],
      results: [],
    };
    const key = valueKey(currentValue);
    activeByValue.set(key, run);

    run.promise = executeRules(run, 0).then(
      outcome => finishRun(run, outcome, null),
      error => finishRun(run, null, error)
    );

    setState({
      status: 'pending',
      valid: undefined,
      errors: [],
      results: [],
      error: null,
    }, generation);
    return run.promise;
  }

  function setValue(value) {
    if (destroyed) {
      throw createFieldError(
        'ValidationFieldError',
        'VALIDATION_FIELD_DESTROYED',
        `Validation field "${name}" was destroyed`
      );
    }

    if (value === currentValue) {
      return getState();
    }

    const active = activeByValue.get(valueKey(currentValue));
    if (active) {
      cancelRun(active);
    }

    currentValue = value;
    generation += 1;
    state = {
      name,
      value: currentValue,
      status: 'idle',
      valid: undefined,
      errors: [],
      results: [],
      error: null,
      generation,
    };
    emit();
    return getState();
  }

  function validate(value) {
    if (destroyed) {
      return Promise.reject(createFieldError(
        'ValidationFieldError',
        'VALIDATION_FIELD_DESTROYED',
        `Validation field "${name}" was destroyed`
      ));
    }

    if (arguments.length > 0 && value !== currentValue) {
      setValue(value);
    }

    const key = valueKey(currentValue);
    const active = activeByValue.get(key);
    if (active && active.generation === generation) {
      return active.promise;
    }

    if (cacheEnabled && cache.has(key)) {
      const cached = cache.get(key);
      setState(cachedState({ name }, cached, generation), generation);
      return Promise.resolve(getState());
    }

    return startValidation();
  }

  function cancel() {
    const active = activeByValue.get(valueKey(currentValue));
    if (!active) {
      return false;
    }

    cancelRun(active);
    generation += 1;
    setState({
      status: 'cancelled',
      valid: undefined,
      errors: [],
      results: [],
      error: null,
    }, generation);
    return true;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('listener must be a function');
    }

    listeners.push(listener);
    return function unsubscribe() {
      const index = listeners.indexOf(listener);
      if (index !== -1) {
        listeners.splice(index, 1);
      }
    };
  }

  function getCachedResult(value) {
    const cached = cache.get(valueKey(value));
    if (!cached) {
      return undefined;
    }

    return cachedState({ name }, cached, generation);
  }

  function clearCache() {
    cache.clear();
  }

  function destroy() {
    if (destroyed) {
      return;
    }

    destroyed = true;
    activeByValue.forEach((run) => {
      run.canceled = true;
      run.handles.forEach((handle) => {
        handle.cancel();
      });
    });
    state = Object.assign({}, state, {
      status: 'cancelled',
      valid: undefined,
      errors: [],
      results: [],
      error: null,
    });
    activeByValue.clear();
    listeners.length = 0;
    cache.clear();
  }

  if (typeof options.onResult === 'function') {
    subscribe(options.onResult);
  }

  return {
    name,
    setValue,
    validate,
    cancel,
    getState,
    getCachedResult,
    clearCache,
    subscribe,
    destroy,
  };
}
