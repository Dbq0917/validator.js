const defaultConcurrency = 4;
const defaultRetries = 1;
const defaultBudget = Infinity;

function createSchedulerError(name, code, message, details) {
  const error = new Error(message);
  error.name = name;
  error.code = code;

  if (details) {
    Object.keys(details).forEach((key) => {
      error[key] = details[key];
    });
  }

  return error;
}

function createCancelledError(key) {
  return createSchedulerError(
    'ValidationCancelledError',
    'VALIDATION_CANCELLED',
    'Validation was cancelled',
    { key }
  );
}

function createBudgetError(key) {
  return createSchedulerError(
    'ValidationBudgetError',
    'VALIDATION_BUDGET_EXCEEDED',
    'Validation budget was exhausted',
    { key }
  );
}

function positiveIntegerOption(value, fallback, name, allowInfinity) {
  if (value === undefined) {
    return fallback;
  }

  if (allowInfinity && value === Infinity) {
    return value;
  }

  if (typeof value !== 'number' || !isFinite(value) || value <= 0 || Math.floor(value) !== value) {
    throw new TypeError(`${name} must be a positive integer`);
  }

  return value;
}

function nonNegativeIntegerOption(value, fallback, name) {
  if (value === undefined) {
    return fallback;
  }

  if (typeof value !== 'number' || !isFinite(value) || value < 0 || Math.floor(value) !== value) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }

  return value;
}

function defaultIsRetryable(error) {
  if (!error || typeof error !== 'object') {
    return false;
  }

  if (error.retryable === true || error.transient === true || error.temporary === true) {
    return true;
  }

  if (error.retryable === false || error.transient === false || error.temporary === false) {
    return false;
  }

  const status = error.status || error.statusCode;
  if (typeof status === 'number') {
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }

  const code = error.code;
  if (code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT'
    || code === 'ESOCKETTIMEDOUT' || code === 'EAI_AGAIN' || code === 'ENOTFOUND'
    || code === 'EPIPE' || code === 'ERR_NETWORK') {
    return true;
  }

  return error.name === 'NetworkError' || error.name === 'TimeoutError';
}

function createAbortController() {
  if (typeof AbortController === 'function') {
    return new AbortController();
  }

  const listeners = [];
  const signal = {
    aborted: false,
    onabort: null,
    addEventListener(type, listener) {
      if (type === 'abort' && typeof listener === 'function') {
        listeners.push(listener);
      }
    },
    removeEventListener(type, listener) {
      if (type !== 'abort') {
        return;
      }

      const index = listeners.indexOf(listener);
      if (index !== -1) {
        listeners.splice(index, 1);
      }
    },
  };

  return {
    signal,
    abort() {
      if (signal.aborted) {
        return;
      }

      signal.aborted = true;
      if (typeof signal.onabort === 'function') {
        signal.onabort();
      }

      listeners.slice().forEach((listener) => {
        listener();
      });
    },
  };
}

function retryDelayMs(option, attempt, error) {
  const delay = typeof option === 'function' ? option(attempt, error) : option;

  if (typeof delay !== 'number' || !isFinite(delay) || delay < 0) {
    throw new TypeError('retryDelay must return a non-negative number');
  }

  return delay;
}

export default function createValidationScheduler(options = {}) {
  const concurrency = positiveIntegerOption(
    options.concurrency,
    defaultConcurrency,
    'concurrency'
  );
  const budget = positiveIntegerOption(options.budget, defaultBudget, 'budget', true);
  const retries = nonNegativeIntegerOption(
    options.retries === undefined ? options.maxRetries : options.retries,
    defaultRetries,
    'retries'
  );
  const retryDelay = options.retryDelay === undefined ? 0 : options.retryDelay;
  const isRetryable = options.isRetryable || defaultIsRetryable;
  const cacheEnabled = options.cache !== false;
  const cacheSize = positiveIntegerOption(options.cacheSize, Infinity, 'cacheSize', true);

  if (typeof retryDelay !== 'number' && typeof retryDelay !== 'function') {
    throw new TypeError('retryDelay must be a number or a function');
  }
  if (typeof isRetryable !== 'function') {
    throw new TypeError('isRetryable must be a function');
  }

  const entries = new Map();
  const queue = [];
  const cache = new Map();
  let running = 0;
  let admitted = 0;
  let destroyed = false;
  let generatedKeys = 0;
  let cacheHits = 0;
  let executions = 0;
  let pump;

  function trimCache() {
    if (cacheSize === Infinity) {
      return;
    }

    while (cache.size > cacheSize) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
  }

  function removeEntry(entry) {
    if (entries.get(entry.key) === entry) {
      entries.delete(entry.key);
    }
  }

  function releaseRunning(entry) {
    if (entry.status === 'running') {
      running -= 1;
    }
  }

  function settle(entry, value, error) {
    if (entry.settled) {
      return;
    }

    releaseRunning(entry);
    entry.settled = true;
    entry.status = 'settled';
    removeEntry(entry);
    admitted -= 1;

    if (error) {
      entry.reject(error);
    } else {
      if (cacheEnabled && entry.cache) {
        cache.set(entry.key, value);
        trimCache();
      }
      entry.resolve(value);
    }

    pump();
  }

  function cancelEntry(entry) {
    if (entry.settled) {
      return false;
    }

    if (entry.retryTimer !== null) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }

    entry.canceled = true;
    releaseRunning(entry);
    entry.settled = true;
    entry.status = 'settled';
    removeEntry(entry);
    admitted -= 1;

    if (entry.controller) {
      entry.controller.abort();
    }

    entry.reject(createCancelledError(entry.key));
    pump();
    return true;
  }

  function retry(entry, error) {
    let delay;
    try {
      delay = retryDelayMs(retryDelay, entry.attempt, error);
    } catch (delayError) {
      settle(entry, undefined, delayError);
      return;
    }

    releaseRunning(entry);
    entry.status = 'waiting';
    pump();
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (entry.canceled || entry.settled) {
        return;
      }

      entry.status = 'queued';
      queue.push(entry);
      pump();
    }, delay);
  }

  function fail(entry, error) {
    if (entry.settled) {
      return;
    }

    if (entry.attempt <= retries && isRetryable(error)) {
      retry(entry, error);
      return;
    }

    settle(entry, undefined, error);
  }

  function succeed(entry, value) {
    if (entry.settled) {
      return;
    }

    settle(entry, value);
  }

  function start(entry) {
    if (entry.canceled || entry.settled) {
      return;
    }

    entry.status = 'running';
    entry.attempt += 1;
    entry.controller = createAbortController();
    running += 1;
    executions += 1;

    let output;
    try {
      output = entry.task({
        key: entry.key,
        attempt: entry.attempt,
        signal: entry.controller.signal,
      });
    } catch (error) {
      fail(entry, error);
      return;
    }

    Promise.resolve(output).then(
      value => succeed(entry, value),
      error => fail(entry, error)
    );
  }

  pump = function pumpQueue() {
    while (!destroyed && running < concurrency) {
      let entry = null;

      while (queue.length > 0) {
        const candidate = queue.shift();
        if (!candidate.canceled && !candidate.settled && candidate.status === 'queued') {
          entry = candidate;
          break;
        }
      }

      if (!entry) {
        return;
      }

      start(entry);
    }
  };

  function createHandle(entry) {
    let canceled = false;

    return {
      key: entry.key,
      promise: entry.promise,
      cancel() {
        if (canceled) {
          return false;
        }

        canceled = true;
        if (entry.settled) {
          return false;
        }

        entry.refs -= 1;
        if (entry.refs > 0) {
          return true;
        }

        return cancelEntry(entry);
      },
    };
  }

  function createResolvedHandle(key, value) {
    return {
      key,
      promise: Promise.resolve(value),
      cancel() {
        return false;
      },
    };
  }

  function schedule(key, task, scheduleOptions = {}) {
    if (typeof task !== 'function') {
      throw new TypeError('task must be a function');
    }

    let cacheKey = key;
    if (cacheKey === undefined) {
      generatedKeys += 1;
      cacheKey = `__generated_validation_key_${generatedKeys}`;
    }

    if (destroyed) {
      return {
        key: cacheKey,
        promise: Promise.reject(createCancelledError(cacheKey)),
        cancel() {
          return false;
        },
      };
    }

    const useCache = cacheEnabled && scheduleOptions.cache !== false;
    if (useCache && cache.has(cacheKey)) {
      cacheHits += 1;
      return createResolvedHandle(cacheKey, cache.get(cacheKey));
    }

    const existing = entries.get(cacheKey);
    if (existing) {
      existing.refs += 1;
      return createHandle(existing);
    }

    if (admitted >= budget) {
      return {
        key: cacheKey,
        promise: Promise.reject(createBudgetError(cacheKey)),
        cancel() {
          return false;
        },
      };
    }

    const entry = {
      key: cacheKey,
      task,
      cache: useCache,
      refs: 1,
      attempt: 0,
      status: 'queued',
      canceled: false,
      settled: false,
      controller: null,
      retryTimer: null,
      resolve: null,
      reject: null,
      promise: null,
    };

    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    entries.set(cacheKey, entry);
    admitted += 1;
    queue.push(entry);
    pump();
    return createHandle(entry);
  }

  function cancel(key) {
    const entry = entries.get(key);
    return entry ? cancelEntry(entry) : false;
  }

  function cancelAll() {
    Array.from(entries.values()).forEach((entry) => {
      cancelEntry(entry);
    });
  }

  function getCached(key) {
    return cache.has(key) ? cache.get(key) : undefined;
  }

  function clearCache(key) {
    if (key === undefined) {
      cache.clear();
      return;
    }

    cache.delete(key);
  }

  function destroy() {
    destroyed = true;
    cancelAll();
    queue.length = 0;
    cache.clear();
  }

  function stats() {
    let queued = 0;
    let waiting = 0;
    entries.forEach((entry) => {
      if (entry.status === 'queued') {
        queued += 1;
      } else if (entry.status === 'waiting') {
        waiting += 1;
      }
    });

    return {
      running,
      queued,
      waiting,
      admitted,
      budgetRemaining: budget === Infinity ? Infinity : budget - admitted,
      cacheSize: cache.size,
      cacheHits,
      executions,
    };
  }

  return {
    schedule,
    cancel,
    cancelAll,
    getCached,
    clearCache,
    destroy,
    stats,
  };
}
