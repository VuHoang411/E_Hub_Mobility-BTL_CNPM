export class AppError extends Error {
  constructor({
    status = 500,
    code = 'INTERNAL_ERROR',
    message = 'Da xay ra loi.',
    hint = null,
    extra = null,
  }) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.extra = extra && typeof extra === 'object' ? extra : null;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      ...(this.extra || {}),
    };
  }
}

export function badRequest(code, message, hint = null, extra = null) {
  return new AppError({ status: 400, code, message, hint, extra });
}

export function unauthorized(code, message, hint = null, extra = null) {
  return new AppError({ status: 401, code, message, hint, extra });
}

export function forbidden(code, message, hint = null, extra = null) {
  return new AppError({ status: 403, code, message, hint, extra });
}

export function notFound(code, message, hint = null, extra = null) {
  return new AppError({ status: 404, code, message, hint, extra });
}

export function conflict(code, message, hint = null, extra = null) {
  return new AppError({ status: 409, code, message, hint, extra });
}

export function notImplemented(code, message, hint = null, extra = null) {
  return new AppError({ status: 501, code, message, hint, extra });
}

export function serviceUnavailable(code, message, hint = null, extra = null) {
  return new AppError({ status: 503, code, message, hint, extra });
}

export function invalidTransition(entity, from, to, allowed = null) {
  const allowedText =
    Array.isArray(allowed) && allowed.length > 0
      ? `Cac trang thai hop le tu ${from}: ${allowed.join(', ')}.`
      : 'Kiem tra lai vong doi trang thai hop le theo §4.';

  return new AppError({
    status: 409,
    code: 'INVALID_STATE_TRANSITION',
    message: `Khong the chuyen trang thai ${entity} tu ${from} sang ${to}.`,
    hint: allowedText,
  });
}

export function mapPgError(err) {
  if (!err || !err.code) return null;

  if (err.code === '23505') {
    return conflict(
      'RESOURCE_CONFLICT',
      'Tai nguyen vua bi nguoi khac giu hoac da ton tai ban ghi trung lap.',
      'Lam moi trang thai va thu lai.'
    );
  }
  if (err.code === '23P01') {
    return conflict(
      'TIME_SLOT_OVERLAP',
      'Khoang thoi gian giu tai nguyen bi chong lan voi lich khac.',
      'Chon khung gio hoac tai nguyen khac.'
    );
  }
  if (err.code === '23503') {
    return badRequest(
      'FOREIGN_KEY_VIOLATION',
      'Tham chieu du lieu khong ton tai.',
      'Kiem tra lai ma tai nguyen lien quan.'
    );
  }
  if (err.code === '23514') {
    return badRequest(
      'CONSTRAINT_VIOLATION',
      'Gia tri khong thoa man rang buoc du lieu.',
      'Kiem tra lai trang thai, nguong hoac khoang thoi gian hop le.'
    );
  }
  if (err.code === '22P02') {
    return badRequest(
      'INVALID_INPUT_FORMAT',
      'Dinh dang tham so khong hop le (vi du UUID sai).',
      'Kiem tra lai dinh dang ID trong yeu cau.'
    );
  }
  return null;
}