(() => {
  const dialog = document.querySelector('#support-dialog');
  const form = document.querySelector('#support-form');
  const status = document.querySelector('#support-status');
  const success = document.querySelector('#support-success');
  const reference = document.querySelector('#support-reference');
  const trackingLink = document.querySelector('#support-tracking-link');
  if (!dialog || !form || !status || !success || !reference || !trackingLink) return;

  const body = document.body;
  const endpoint = body.dataset.supportEndpoint || '/support/public';
  const source = body.dataset.supportSource || 'ninebelow';
  const submit = form.querySelector('button[type="submit"]');
  const emptyLink = trackingLink.href;
  const submitLabel = submit.textContent;
  let generation = 0;
  const isOpen = () => dialog.hasAttribute('open');

  function openDialog() {
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    window.setTimeout(() => form.querySelector('input[name="name"]')?.focus(), 30);
  }

  function closeDialog() {
    resetForm();
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }

  function resetForm() {
    // A response from a closed form must not reveal a case in a later session.
    generation++;
    submit.disabled = false;
    submit.textContent = submitLabel;
    form.reset();
    form.hidden = false;
    success.hidden = true;
    status.textContent = '';
    reference.textContent = '';
    trackingLink.href = emptyLink;
  }

  dialog.addEventListener('cancel', resetForm);
  dialog.addEventListener('close', () => {
    if (!isOpen()) resetForm();
  });
  window.addEventListener('pagehide', closeDialog);

  document.querySelectorAll('[data-support-open]').forEach(button => {
    button.addEventListener('click', openDialog);
  });
  document.querySelectorAll('[data-support-close]').forEach(button => {
    button.addEventListener('click', closeDialog);
  });
  document.querySelectorAll('[data-support-new]').forEach(button => {
    button.addEventListener('click', resetForm);
  });
  dialog.addEventListener('click', event => {
    if (event.target === dialog) closeDialog();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!isOpen() || form.hidden || submit.disabled) return;
    if (!form.reportValidity()) return;
    const request = ++generation;
    submit.disabled = true;
    submit.textContent = 'Sending...';
    status.textContent = 'Keep this window open for your private case link.';

    const values = Object.fromEntries(new FormData(form).entries());
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product: source,
          source,
          name: values.name,
          email: values.email,
          category: values.category,
          subject: values.subject,
          message: values.message,
          supportFaxNumber__nb_71: values.supportFaxNumber__nb_71,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (request !== generation || !isOpen()) return;
      if (!response.ok) throw new Error(payload.error || 'We could not submit your request. Please try again.');
      if (!payload.reference || !payload.trackingUrl) {
        throw new Error('We could not create a private tracking link. Please submit the form again.');
      }
      form.reset();
      status.textContent = '';
      reference.textContent = payload.reference;
      trackingLink.href = payload.trackingUrl;
      form.hidden = true;
      success.hidden = false;
      success.focus?.();
    } catch (error) {
      if (request !== generation || !isOpen()) return;
      status.textContent = error instanceof Error ? error.message : 'We could not submit your request. Please try again.';
    } finally {
      if (request === generation) {
        submit.disabled = false;
        submit.textContent = submitLabel;
      }
    }
  });

  const query = new URLSearchParams(window.location.search);
  if (query.get('support') === '1') {
    if (query.get('topic') === 'deletion') {
      form.elements.category.value = 'privacy';
      form.elements.subject.value = 'Nine Below account deletion request';
    }
    openDialog();
  }
})();
