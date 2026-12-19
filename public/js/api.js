// Thin fetch wrapper. All requests send the session cookie automatically.
const api = {
  confirmPassword(path) {
    if (document.getElementById('confirmAccess')) return Promise.reject(new Error('A confirmation is already open.'));
    return new Promise((resolve, reject) => {
      const dialog = document.createElement('dialog');
      dialog.id = 'confirmAccess';
      dialog.setAttribute('aria-labelledby', 'confirmTitle');
      dialog.innerHTML = `<form method="dialog"><h2 id="confirmTitle">Confirm account change</h2>
      <p>Enter your own portal password to proceed.</p>
      <div class="field"><label for="confirmPw">Your password</label><input id="confirmPw" type="password" autocomplete="current-password" required autofocus></div>
      <div class="modal-actions"><button class="btn btn-ghost" type="button">Cancel</button><button class="btn btn-primary" value="confirm">Confirm</button></div></form>`;
      if (path.endsWith('/access')) dialog.querySelector('h2').textContent = 'Confirm access change';
      document.body.append(dialog);
      dialog.querySelector('button').onclick = () => dialog.close('cancel');
      dialog.onclose = () => {
        const field = dialog.querySelector('input');
        const password = field.value;
        field.value = '';
        dialog.remove();
        if (dialog.returnValue === 'confirm' && password) resolve(password);
        else reject(new Error('Change canceled.'));
      };
      dialog.showModal();
    });
  },
  async req(method, path, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch('/api' + path, opts);
    let data = null;
    try {
      data = await res.json();
    } catch (_e) {
      /* no body */
    }
    if (res.status === 403 && data?.code === 'CONFIRM_PASSWORD' && !body?.confirmPassword) {
      const confirmPassword = await this.confirmPassword(path);
      return this.req(method, path, { ...body, confirmPassword });
    }
    if (!res.ok)
      throw Object.assign(new Error((data && data.error) || `Request failed (${res.status})`), { code: data?.code });
    return data;
  },
  get(p) {
    return this.req('GET', p);
  },
  post(p, b) {
    return this.req('POST', p, b || {});
  },
  put(p, b) {
    return this.req('PUT', p, b || {});
  },
  del(p) {
    return this.req('DELETE', p);
  },
};
