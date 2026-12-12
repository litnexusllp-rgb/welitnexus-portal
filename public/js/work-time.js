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
    root.querySelector('[data-elapsed]').textContent = running
      ? duration(performance.now() - timer.started)
      : '00:00:00';
    root.querySelector('[data-state]').textContent = running
      ? 'Tracking work time'
      : active
        ? 'A timer is running in another tab or device.'
        : 'Timer stopped';
    root.querySelector('[data-start]').disabled =
      busy || !settings || Boolean(running || active) || !window.IdleDetector;
    root.querySelector('[data-stop]').disabled = busy || !(running || active);
    const message = root.querySelector('[data-message]');
    if (message.textContent !== notice) message.textContent = notice;
  }

  function historyTable(target, rows, team) {
    target.replaceChildren();
    if (!rows.length) {
      target.textContent = 'No work sessions yet.';
      return;
    }
    const table = document.createElement('table');
    const header = table.createTHead().insertRow();
    for (const label of [...(team ? ['Employee'] : []), 'Started', 'Ended', 'Tracked time', 'Status']) {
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
      const { session } = await api.post('/work-time/start');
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
        <div class="table-wrap" data-history>Loading…</div>
      </section>
      <section class="card" data-team hidden>
        <h2>Recent team sessions</h2>
        <div class="table-wrap" data-team-history></div>
      </section>`;
    root.querySelector('[data-start]').addEventListener('click', () => void begin());
    root.querySelector('[data-stop]').addEventListener('click', () => void end('manual'));
    root.querySelector('[data-refresh]').addEventListener('click', () => void refresh());
    updateControls();
    void refresh();
  }

  window.addEventListener('pagehide', () => disconnect(true));
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) void refresh();
  });
  return { mount, disconnect };
})();
