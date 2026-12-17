import React from 'react';

/**
 * Banner loi nghiep vu thong nhat toan ung dung theo §11 & Quy tac 8:
 * Luon hien thi ma loi (code), thong diep (message) va goi y buoc tiep theo (hint).
 */
export default function ErrorBanner({ error, onDismiss = null }) {
  if (!error) return null;

  const code = error.code || 'ERROR';
  const message = error.message || 'Da xay ra loi trong qua trinh xu ly.';
  const hint = error.hint || null;

  return (
    <div className="error-banner" role="alert">
      <div className="error-banner-body">
        <div>
          <strong className="error-code">[{code}]</strong> <span>{message}</span>
        </div>
        {hint && <div className="error-hint">Gợi ý: {hint}</div>}
      </div>
      {onDismiss && (
        <button
          type="button"
          className="error-dismiss-btn"
          onClick={onDismiss}
          aria-label="Đóng thông báo lỗi"
        >
          ×
        </button>
      )}
    </div>
  );
}