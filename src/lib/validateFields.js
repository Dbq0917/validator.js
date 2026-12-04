export default function validateFields(fields) {
  if (!Array.isArray(fields)) {
    throw new TypeError('fields must be an array');
  }

  const validations = fields.map((field) => {
    if (!field || typeof field.validate !== 'function') {
      throw new TypeError('each field must provide a validate function');
    }

    return Promise.resolve().then(() => field.validate()).then(
      result => result,
      (error) => {
        if (typeof field.getState === 'function') {
          return Object.assign({}, field.getState(), { error });
        }
        return { status: 'error', error };
      }
    );
  });

  return Promise.all(validations);
}
