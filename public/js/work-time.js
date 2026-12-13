/* Device-wide idle state is supplied by the browser. Input contents are never collected. */
window.WorkTime = (() => {
  const reasonLabels = {
    manual: 'Stopped manually',
    idle: 'Idle cutoff',
    locked: 'Screen locked',
    closed: 'Portal closed',
    disconnected: 'Connection lost',
  };
  let root;
  let timer;
  let settings;
  let busy = false;
  let notice = '';
  let refreshVersion = 0;
  const draft = { clientId: '', clientLabel: '', taskId: '', taskLabel: '' };

  function duration(ms) {
    const secs = Math.max(0, Math.floor(ms / 1000));
    return [Math.floor(secs / 3600), Math.floor(secs / 60) % 60, secs % 60]
      .map((part) => String(part).padStart(2, '0'))
      .join(':');
  }

  function updateControls() {
    if (!root?.isConnected) return;
    const running = timer?.session;
    const active = settings?.active;
    const activeSession = running ?? settings?.history.find((entry) => entry.id === active?.id);
    const labels = [activeSession?.client_name, activeSession?.task_title].filter(Boolean).join(' · ');
    const context = root.querySelector('[data-active-context]');
    if (context.textContent !== labels) context.textContent = labels;
    root.querySelector('[data-work-fields]').hidden = Boolean(running || active);
    root.querySelector('[data-work-fields]').disabled = busy || !settings;
    root.querySelector('[data-elapsed]').textContent = running
      ? duration(performance.now() - timer.started)
      : '00:00:00';
    root.querySelector('[data-state]').textContent = running
      ? 'Tracking work time'
      : active
        ? 'A timer is running in another tab or device.'
        : 'Timer stopped';
    root.querySelector('[data-start]').disabled =
      busy ||
      !settings ||
      Boolean(running || active) ||
      !window.IdleDetector ||
      (draft.clientId === 'custom' && !draft.clientLabel.trim()) ||
      (draft.taskId === 'custom' && !draft.taskLabel.trim());
    root.querySelector('[data-stop]').disabled = busy || !(running || active);
    const message = root.querySelector('[data-message]');
    if (message.textContent !== notice) message.textContent = notice;
  }

  function updateOptions() {
    const client = root.querySelector('[data-client]');
    const task = root.querySelector('[data-task]');
    const clients = settings?.clients ?? [];
    const tasks = settings?.tasks ?? [];
    client.replaceChildren(
      new Option('No client / internal work', ''),
      new Option('Enter a client name', 'custom'),
      ...clients.map((entry) => new Option(entry.name, entry.id)),
    );
    client.value = draft.clientId;
    if (client.selectedIndex === -1) {
      draft.clientId = '';
      client.value = '';
    }
    root.querySelector('[data-custom-client]').hidden = draft.clientId !== 'custom';
    root.querySelector('[data-client-label]').value = draft.clientLabel;
    const names = new Map(clients.map((entry) => [entry.id, entry.name]));
    const visibleTasks = tasks.filter(
      (entry) => !draft.clientId || entry.client_id == null || String(entry.client_id) === draft.clientId,
    );
    task.replaceChildren(
      new Option('No task selected', ''),
      new Option('Enter a task description', 'custom'),
      ...visibleTasks.map((entry) => {
        const name = names.get(entry.client_id);
        return new Option(name && !draft.clientId ? entry.title + ' · ' + name : entry.title, entry.id);
      }),
    );
    task.value = draft.taskId;
    if (task.selectedIndex === -1) {
      draft.taskId = '';
      task.value = '';
    }
    root.querySelector('[data-custom-task]').hidden = draft.taskId !== 'custom';
    root.querySelector('[data-task-label]').value = draft.taskLabel;
  }

  function historyTable(target, rows, team) {
    target.replaceChildren();
    if (!rows.length) {
      target.textContent = 'No work sessions yet.';
      return;
    }
    const table = document.createElement('table');
    const header = table.createTHead().insertRow();
    for (const label of [
      ...(team ? ['Employee'] : []),
      'Client',
      'Task',
      'Started',
      'Ended',
      'Tracked time',
      'Status',
    ]) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = label;
      header.append(th);
    }
    const body = table.createTBody();
    const formatDate = (ms) => new Date(ms).toLocaleString();
    for (const entry of rows) {
      const row = body.insertRow();
      const values = [
        ...(team ? [entry.name] : []),
        entry.client_name ?? '—',
        entry.task_title ?? '—',
        formatDate(entry.started_at),
        entry.ended_at == null ? '—' : formatDate(entry.ended_at),
        duration((entry.ended_at ?? entry.last_seen_at) - entry.started_at),
        reasonLabels[entry.stop_reason] ?? 'Running',
      ];
      values.forEach((value) => {
        row.insertCell().textContent = value;
      });
    }
    target.append(table);
  }

  async function refresh() {
    const view = root;
    if (!view?.isConnected) return;
    const sessionId = timer?.session?.id;
    const version = ++refreshVersion;
    try {
      const result = await api.get('/work-time');
      if (version !== refreshVersion || !view.isConnected) return;
      settings = result;
      updateOptions();
      if (sessionId && sessionId === timer?.session?.id && sessionId !== settings.active?.id) {
        releaseTimer();
        notice = 'Your timer has stopped. You can start a new session.';
      }
      view.querySelector('[data-idle-minutes]').textContent = result.idle_ms / 60000;
      historyTable(view.querySelector('[data-history]'), result.history, false);
      view.querySelector('[data-team]').hidden = result.team === null;
      if (result.team) historyTable(view.querySelector('[data-team-history]'), result.team, true);
    } catch (error) {
      if (version === refreshVersion && view.isConnected) notice = error.message;
    }
    updateControls();
  }

  function releaseTimer() {
    if (!timer) return;
    clearInterval(timer.interval);
    clearInterval(timer.displayInterval);
    timer.controller.abort();
    timer = null;
  }

  function disconnect(reportClose = false) {
    if (reportClose && timer?.session) {
      const body = new Blob([JSON.stringify({ id: timer.session.id, reason: 'closed' })], { type: 'application/json' });
      navigator.sendBeacon('/api/work-time/stop', body);
    }
    releaseTimer();
    ++refreshVersion;
    settings = null;
    notice = '';
    Object.assign(draft, { clientId: '', clientLabel: '', taskId: '', taskLabel: '' });
  }

  async function end(reason) {
    const id = timer?.session?.id ?? settings?.active?.id;
    if (!id || busy) return;
    const ownTimer = timer;
    busy = true;
    notice = '';
    releaseTimer();
    updateControls();
    try {
      await api.post('/work-time/stop', { id, reason });
      notice = reasonLabels[reason] + '.';
    } catch (error) {
      notice = ownTimer ? 'The timer disconnected. Tracking ends at the last confirmed check-in.' : error.message;
    } finally {
      await refresh();
      busy = false;
      updateControls();
    }
  }

  function stopReason(detector) {
    if (detector.screenState === 'locked') return 'locked';
    if (detector.userState === 'idle') return 'idle';
    return null;
  }

  async function checkTimer(current) {
    if (timer !== current) return;
    const reason = stopReason(current.detector);
    if (reason) {
      await end(reason);
      return;
    }
    if (current.checking) return;
    current.checking = true;
    try {
      const { session } = await api.post('/work-time/heartbeat', { id: current.session.id });
      if (session.ended_at != null && timer === current) {
        releaseTimer();
        notice = reasonLabels[session.stop_reason] + '.';
        await refresh();
      }
    } catch (_error) {
      if (timer === current) {
        releaseTimer();
        notice = 'The timer disconnected. Tracking ends at the last confirmed check-in.';
        await refresh();
      }
    } finally {
      current.checking = false;
    }
  }

  async function begin() {
    if (busy || !settings || timer) return;
    const policy = settings;
    const payload = {
      client_id: draft.clientId && draft.clientId !== 'custom' ? Number(draft.clientId) : null,
      client_label: draft.clientId === 'custom' ? draft.clientLabel.trim() : '',
      task_id: draft.taskId && draft.taskId !== 'custom' ? Number(draft.taskId) : null,
      task_label: draft.taskId === 'custom' ? draft.taskLabel.trim() : '',
    };
    const current = { controller: new AbortController() };
    timer = current;
    busy = true;
    notice = '';
    updateControls();
    try {
      if ((await window.IdleDetector.requestPermission()) !== 'granted') {
        throw new Error('Allow idle detection in your browser to start the work timer.');
      }
      current.detector = new window.IdleDetector();
      await current.detector.start({ threshold: policy.idle_ms, signal: current.controller.signal });
      if (stopReason(current.detector)) throw new Error('Wake or unlock your device and try again.');
      current.started = performance.now();
      const { session } = await api.post('/work-time/start', payload);
      if (timer !== current) {
        await api.post('/work-time/stop', { id: session.id, reason: 'closed' });
        return;
      }
      current.session = session;
      current.detector.addEventListener(
        'change',
        () => {
          const reason = stopReason(current.detector);
          if (timer === current && reason) void end(reason);
        },
        { signal: current.controller.signal },
      );
      current.interval = setInterval(() => void checkTimer(current), policy.heartbeat_ms);
      current.displayInterval = setInterval(updateControls, 1000);
    } catch (error) {
      if (timer === current) {
        releaseTimer();
        notice = error.message;
      }
    } finally {
      busy = false;
      const reason = timer === current && stopReason(current.detector);
      if (reason) await end(reason);
      else await refresh();
    }
  }

  function mount(view) {
    root = view;
    root.innerHTML = `
      <section class="card">
        <h2>Work timer</h2>
        <p>Keep this portal tab open while you work. With browser permission, the timer stops after
          <span data-idle-minutes>5</span> minutes without device input or when your screen locks.
          Start a new session when you return.</p>
        <strong data-elapsed>00:00:00</strong>
        <p data-state>Loading timer…</p>
        <p data-active-context></p>
        <fieldset aria-label="Session details" data-work-fields style="border:0;margin:0;padding:0;min-width:0">
          <div class="form-row">
            <div class="field">
              <label for="workTimeClient">Client</label>
              <select id="workTimeClient" data-client></select>
              <div data-custom-client hidden>
                <label for="workTimeClientLabel">Client name</label>
                <input type="text" id="workTimeClientLabel" data-client-label maxlength="160">
              </div>
            </div>
            <div class="field">
              <label for="workTimeTask">Task</label>
              <select id="workTimeTask" data-task></select>
              <div data-custom-task hidden>
                <label for="workTimeTaskLabel">Task description</label>
                <input type="text" id="workTimeTaskLabel" data-task-label maxlength="160">
              </div>
            </div>
          </div>
        </fieldset>
        <div class="row-actions">
          <button type="button" class="btn btn-primary" data-start disabled>Start timer</button>
          <button type="button" class="btn btn-ghost" data-stop disabled>Stop timer</button>
          <button type="button" class="btn btn-ghost" data-refresh>Refresh</button>
        </div>
        <p role="status" data-message></p>
        ${window.IdleDetector ? '' : '<p>Open the portal in desktop Chrome or Edge to start a timer with device-wide idle detection.</p>'}
      </section>
      <section class="card">
        <h2>Recent sessions</h2>
        <div class="table-wrap" style="overflow-x:auto" data-history>Loading…</div>
      </section>
      <section class="card" data-team hidden>
        <h2>Recent team sessions</h2>
        <div class="table-wrap" style="overflow-x:auto" data-team-history></div>
      </section>`;
    root.querySelector('[data-client]').addEventListener('change', (event) => {
      draft.clientId = event.target.value;
      const task = settings?.tasks?.find((entry) => String(entry.id) === draft.taskId);
      if (task?.client_id != null && String(task.client_id) !== draft.clientId) draft.taskId = '';
      updateOptions();
      updateControls();
    });
    root.querySelector('[data-task]').addEventListener('change', (event) => {
      draft.taskId = event.target.value;
      const task = settings?.tasks?.find((entry) => String(entry.id) === draft.taskId);
      if (task?.client_id != null) draft.clientId = String(task.client_id);
      updateOptions();
      updateControls();
    });
    root.querySelector('[data-client-label]').addEventListener('input', (event) => {
      draft.clientLabel = event.target.value;
      updateControls();
    });
    root.querySelector('[data-task-label]').addEventListener('input', (event) => {
      draft.taskLabel = event.target.value;
      updateControls();
    });
    root.querySelector('[data-start]').addEventListener('click', () => void begin());
    root.querySelector('[data-stop]').addEventListener('click', () => void end('manual'));
    root.querySelector('[data-refresh]').addEventListener('click', () => void refresh());
    if (settings) updateOptions();
    updateControls();
    void refresh();
  }

  window.addEventListener('pagehide', () => disconnect(true));
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) void refresh();
  });
  return { mount, disconnect };
})();
