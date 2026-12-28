(() => {
  const passwordForm = document.querySelector('#password-delete-form');
  const emailForm = document.querySelector('#email-delete-form');
  const codeForm = document.querySelector('#verification-fields');
  const passwordStatus = document.querySelector('#password-delete-status');
  const emailStatus = document.querySelector('#email-delete-status');
  const success = document.querySelector('#deletion-success');
  const requestButton = document.querySelector('#request-code-button');
  const forms = [passwordForm, emailForm, codeForm];
  let verification;
  let pending;

  function clearCode() {
    verification = undefined;
    codeForm.reset();
    codeForm.hidden = true;
    requestButton.textContent = 'Send verification code';
    emailStatus.textContent = '';
  }

  function clearAll() {
    clearCode();
    passwordForm.reset();
    emailForm.reset();
    passwordStatus.textContent = '';
  }

  function setBusy(busy) {
    for (const form of forms) {
      for (const field of form.elements) field.disabled = busy;
    }
  }

  function showSuccess() {
    clearAll();
    document.querySelector('.deletion-options').hidden = true;
    document.querySelector('.deletion-warning').hidden = true;
    success.hidden = false;
    success.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function submit(event) {
    event.preventDefault();
    if (pending || !success.hidden) return;
    const form = event.currentTarget;
    const requesting = form === emailForm;
    const status = form === passwordForm ? passwordStatus : emailStatus;
    if (requesting) clearCode();
    if (!form.reportValidity()) return;
    const body = Object.fromEntries(new FormData(form).entries());
    if (form === codeForm) {
      const identity = new FormData(emailForm);
      if (!verification || verification.email !== identity.get('email')
          || verification.displayName !== identity.get('displayName')) {
        clearCode();
        emailStatus.textContent = 'Request a new code for this player.';
        return;
      }
      body.requestId = verification.id;
    }
    const action = requesting ? 'request' : form === passwordForm ? 'password' : 'confirm';
    const task = new AbortController();
    pending = task;
    setBusy(true);
    status.textContent = requesting ? 'Sending…' : 'Deleting…';
    try {
      const response = await fetch('/account/delete/' + action, {
        method: 'POST', redirect: 'error', signal: task.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => null);
      if (pending !== task) return;
      if (!response.ok || payload?.ok !== true) {
        status.textContent = !response.ok && typeof payload?.error === 'string'
          ? payload.error : 'The request could not be confirmed. Please try again or contact Support.';
        return;
      }
      if (!requesting) {
        showSuccess();
        return;
      }
      if (typeof payload.requestId !== 'string' || !payload.requestId.trim()) {
        emailStatus.textContent = 'Request a new code or contact Support.';
        return;
      }
      verification = { id: payload.requestId, displayName: body.displayName, email: body.email };
      codeForm.hidden = false;
      requestButton.textContent = 'Send another code';
      emailStatus.textContent = payload.message;
    } catch {
      if (pending === task) status.textContent = 'The request could not be confirmed. Please try again or contact Support.';
    } finally {
      if (pending === task) {
        pending = undefined;
        setBusy(false);
        if (form === passwordForm) form.elements.password.value = '';
        if (form === codeForm) form.reset();
      }
    }
  }

  for (const form of forms) form.addEventListener('submit', submit);
  emailForm.addEventListener('input', clearCode);
  window.addEventListener('pagehide', () => {
    pending?.abort();
    pending = undefined;
    setBusy(false);
    clearAll();
  });
  document.querySelector('#deletion-loading').hidden = true;
  document.querySelector('.deletion-grid').hidden = false;
})();
