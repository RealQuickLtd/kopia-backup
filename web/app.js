import { html, render, useState, useEffect, useCallback, useRef } from '/vendor/preact-htm.js';

// ---------------------------------------------------------------- api

let onUnauthorized = () => {};

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: { 'x-requested-with': 'kopia-backup', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/auth/')) {
    onUnauthorized(data);
    throw new Error(data.error || 'Signed out');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
  return data;
}

// ---------------------------------------------------------------- formatting

function bytes(n) {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 100 ? 1 : 0)} ${u[i]}`;
}

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 0) return inFuture(iso);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86400);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

function inFuture(iso) {
  if (!iso) return '';
  const s = Math.round((Date.parse(iso) - Date.now()) / 1000);
  if (s < 60) return 'in a moment';
  if (s < 3600) return `in ${Math.ceil(s / 60)} min`;
  if (s < 86400) return `at ${new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  return new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

const dateTime = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');

function duration(ms) {
  if (ms == null) return '';
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

function describeCron(expr) {
  const m = /^(\d+) (\d+) \* \* \*$/.exec(expr);
  if (m) return `Every day at ${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}`;
  const h = /^0 \*\/(\d+) \* \* \*$/.exec(expr);
  if (h) return `Every ${h[1]} hours`;
  const w = /^(\d+) (\d+) \* \* (\d)$/.exec(expr);
  if (w) return `Every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][+w[3]]} at ${w[2].padStart(2, '0')}:${w[1].padStart(2, '0')}`;
  return `Cron: ${expr}`;
}

const STATUS_WORD = { success: 'Succeeded', warning: 'Succeeded with warnings', failed: 'Failed', running: 'Running' };
const TRIGGER_WORD = { schedule: 'Scheduled', manual: 'Started from dashboard', 'catch-up': 'Catch-up after downtime', cli: 'Started from command line' };

// ---------------------------------------------------------------- router + toast

function useRoute() {
  const [hash, setHash] = useState(location.hash.slice(1) || '/');
  useEffect(() => {
    const on = () => { setHash(location.hash.slice(1) || '/'); window.scrollTo(0, 0); };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
}
const go = (path) => { location.hash = path; };

let pushToast = () => {};
function Toast() {
  const [t, setT] = useState(null);
  const timer = useRef();
  pushToast = (msg, kind = 'info') => {
    setT({ msg, kind });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setT(null), kind === 'error' ? 7000 : 3500);
  };
  return t ? html`<div class=${`toast ${t.kind}`} role="status">${t.msg}</div>` : null;
}

function usePoll(fn, ms, deps = []) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    try { setData(await fn()); setError(null); } catch (e) { setError(e.message); }
  }, deps);
  useEffect(() => {
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, typeof ms === 'function' ? 5000 : ms);
    return () => clearInterval(id);
  }, [load]);
  return [data, error, load];
}

// ---------------------------------------------------------------- app

function App() {
  const [me, setMe] = useState(undefined);
  const [denied, setDenied] = useState(null);
  const route = useRoute();

  const loadMe = useCallback(async () => {
    try { setMe(await api('/me')); setDenied(null); } catch { /* onUnauthorized handles it */ }
  }, []);
  useEffect(() => {
    onUnauthorized = (d) => { setMe(null); setDenied(d); };
    loadMe();
  }, []);

  if (me === undefined && !denied) return html`<div class="shell"><p class="skeleton">Loading…</p></div>`;
  if (!me) return html`<${Login} info=${denied} onDone=${loadMe} /><${Toast} />`;

  let page;
  const parts = route.split('/').filter(Boolean);
  if (parts[0] === 'p' && parts[1] && parts[2] === 'edit') page = html`<${Editor} name=${decodeURIComponent(parts[1])} />`;
  else if (parts[0] === 'p' && parts[1]) page = html`<${ProjectPage} name=${decodeURIComponent(parts[1])} />`;
  else if (parts[0] === 'new') page = html`<${Editor} />`;
  else if (parts[0] === 'settings') page = html`<${SettingsPage} />`;
  else page = html`<${Overview} />`;

  const logout = async () => { await api('/auth/logout', { method: 'POST' }).catch(() => {}); location.reload(); };
  return html`
    <div class="shell">
      <header class="topbar">
        <a class="brand" href="#/">Backups <span class="server">${me.server}</span></a>
        <nav>
          <a class="btn" href="#/settings">Settings</a>
          <a class="btn primary" href="#/new">Add project</a>
        </nav>
        <span class="who">
          ${me.identity.via === 'access' ? me.identity.email : 'Emergency access'}
          ${me.identity.via === 'bypass' ? html` <button class="quiet" onClick=${logout}>Sign out</button>` : null}
        </span>
      </header>
      ${page}
    </div>
    <${Toast} />`;
}

// ---------------------------------------------------------------- login

function Login({ info, onDone }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/auth/bypass', { method: 'POST', body: { token } });
      onDone();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return html`
    <main class="login">
      <h1>Sign in to backups</h1>
      <p>${info?.error && info.error !== 'not signed in'
        ? `Cloudflare Access said: ${info.error}.`
        : 'Open this dashboard through its Cloudflare Access address to sign in with your email.'}</p>
      ${info?.bypass
        ? html`
          <form onSubmit=${submit}>
            <label for="tok"><strong>Emergency access</strong></label>
            <p class="help" style="margin:0;font-size:13px">If Cloudflare is down, use the ACCESS_BYPASS token from this server's .env (for example over <code>ssh -L 8080:localhost:8080</code>).</p>
            <input id="tok" type="password" autocomplete="current-password" value=${token} onInput=${(e) => setToken(e.target.value)} required />
            ${error ? html`<div class="error-box">${error}</div>` : null}
            <button class="primary" disabled=${busy || !token}>${busy ? 'Signing in…' : 'Sign in with token'}</button>
          </form>`
        : null}
    </main>`;
}

// ---------------------------------------------------------------- overview

function projectHealth(row) {
  const notes = [];
  let level = 'ok';
  const bump = (l) => { if (l === 'fail' || (l === 'warn' && level === 'ok')) level = l; };
  if (!row.project.enabled) return { level: 'off', notes: [{ kind: '', text: 'Paused' }] };
  if (row.lastRun?.status === 'failed') { bump('fail'); notes.push({ kind: 'fail', text: `Last backup failed: ${row.lastRun.message}` }); }
  if (!row.lastSnapshot) { bump('warn'); notes.push({ kind: 'warn', text: 'No backup yet' }); }
  else if (row.overdue) {
    bump('fail'); notes.push({ kind: 'fail', text: `Overdue: last backup was ${ago(row.lastSnapshot.time)}` });
  }
  for (const w of row.lastRun?.status === 'warning' ? row.lastRun.warnings : []) {
    const important = /dropped|cannot read|not found|kopia reported/.test(w);
    if (important) bump('warn');
    notes.push({ kind: important ? 'warn' : '', text: w });
  }
  return { level, notes };
}

function Overview() {
  const [data, error, reload] = usePoll(() => api('/overview'), 5000);
  if (!data) return error ? html`<div class="error-box">${error}</div>` : html`<p class="skeleton">Loading projects…</p>`;

  const rows = data.projects.map((r) => ({ ...r, health: projectHealth(r) }));
  const active = rows.filter((r) => r.project.enabled);
  const bad = active.filter((r) => r.health.level === 'fail' || r.health.level === 'warn');
  const st = data.status;
  const nextRun = Object.values(st.nextRuns).filter(Boolean).sort()[0];

  let verdict;
  if (st.repoError) {
    verdict = html`<section class="verdict bad"><h1><span class="mark"></span>Can't reach the backup storage</h1><p>${st.repoError}</p></section>`;
  } else if (!rows.length) {
    verdict = html`<section class="verdict"><h1>No projects yet</h1><p>Add a project folder to start backing it up to R2. <a href="#/new">Add your first project</a>.</p></section>`;
  } else {
    const verify = data.lastVerify;
    const verifyText = !verify ? 'Storage has not been verified yet.' : verify.status === 'failed' ? `Last storage check FAILED ${ago(verify.finishedAt)}.` : `Storage last verified ${ago(verify.finishedAt)}.`;
    const runningText = st.running ? `Backing up ${st.running.project} now.` : nextRun ? `Next backup ${inFuture(nextRun)}.` : '';
    verdict = bad.length
      ? html`<section class="verdict bad"><h1><span class="mark"></span>${bad.length} of ${active.length} ${active.length === 1 ? 'project needs' : 'projects need'} attention</h1><p>${runningText} ${verifyText}</p></section>`
      : html`<section class="verdict ok"><h1><span class="mark"></span>${active.length === 1 ? 'Your project is backed up' : `All ${active.length} projects are backed up`}</h1><p>${runningText} ${verifyText}</p></section>`;
  }

  const runNow = async (name) => {
    try {
      const r = await api(`/projects/${encodeURIComponent(name)}/run`, { method: 'POST' });
      pushToast(r.result === 'duplicate' ? `${name} is already queued` : `Backup of ${name} queued`);
      reload();
    } catch (e) { pushToast(e.message, 'error'); }
  };

  return html`
    ${verdict}
    ${st.invalidProjects.length ? html`<div class="error-box" style="margin-bottom:16px">Some project files couldn't be read: ${st.invalidProjects.map((p) => `${p.file} (${p.error})`).join('; ')}</div>` : null}
    ${rows.length ? html`
      <div class="rows">
        ${rows.map((r) => html`<${ProjectRow} row=${r} today=${data.today} running=${st.running?.project === r.project.name} queued=${st.queue.some((q) => q.project === r.project.name)} nextRun=${st.nextRuns[r.project.name]} onRun=${runNow} />`)}
      </div>` : null}`;
}

function ProjectRow({ row, today, running, queued, nextRun, onRun }) {
  const p = row.project;
  const s = row.lastSnapshot;
  return html`
    <div class=${`row ${p.enabled ? '' : 'disabled'}`}>
      <div>
        <a class="name" href=${`#/p/${encodeURIComponent(p.name)}`}>${p.name}</a>
        <span class="folder" title=${p.folder}>${p.folder}</span>
      </div>
      <div class="strip-cell">
        <${DayStrip} days=${row.days} today=${today} />
        <div class="strip-legend"><span>30 days ago</span><span>today</span></div>
      </div>
      <div class="facts">
        ${running ? html`<span><span class="dot running"></span> <strong>Backing up now</strong></span>`
          : queued ? html`<span><strong>Queued</strong></span>`
          : html`<span>Last backup <strong title=${dateTime(s?.time)}>${s ? ago(s.time) : 'never'}</strong></span>`}
        ${s ? html`<span>${bytes(s.size)} in ${s.files.toLocaleString()} files${s.git ? html`, git <code>${s.git.slice(0, 7)}</code>` : ''}</span>` : null}
        ${p.enabled && nextRun ? html`<span>Next ${inFuture(nextRun)}</span>` : null}
      </div>
      <div class="row-actions">
        <button onClick=${() => onRun(p.name)} disabled=${running || queued}>Run now</button>
      </div>
      ${row.health.notes.length ? html`<div class="notes">${row.health.notes.slice(0, 4).map((n) => html`<span class=${`note ${n.kind}`}>${n.text}</span>`)}</div>` : null}
    </div>`;
}

function DayStrip({ days, today }) {
  const [y, m, d] = today.split('-').map(Number);
  const cells = [];
  for (let i = 29; i >= 0; i--) {
    const dt = new Date(y, m - 1, d - i);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    const status = days[key];
    const label = `${dt.toLocaleDateString([], { month: 'short', day: 'numeric' })}: ${status ? STATUS_WORD[status] : 'no backup'}`;
    cells.push(html`<i class=${`${status ?? ''} ${i === 0 ? 'today' : ''}`} title=${label} aria-label=${label}></i>`);
  }
  return html`<div class="strip" role="img" aria-label="Backup results for the last 30 days">${cells}</div>`;
}

// ---------------------------------------------------------------- project page

function ProjectPage({ name }) {
  const [data, error, reload] = usePoll(() => api(`/projects/${encodeURIComponent(name)}`), 5000, [name]);
  const [openRun, setOpenRun] = useState(null);
  const [downloading, setDownloading] = useState(null);

  if (!data) return error ? html`<a class="back" href="#/">Back to all projects</a><div class="error-box">${error}</div>` : html`<p class="skeleton">Loading…</p>`;
  const { project: p, snapshots, runs, nextRun, busy } = data;
  const latest = snapshots[0];

  const runNow = async () => {
    try { await api(`/projects/${encodeURIComponent(name)}/run`, { method: 'POST' }); pushToast('Backup queued'); reload(); } catch (e) { pushToast(e.message, 'error'); }
  };
  const remove = async () => {
    if (!confirm(`Stop backing up "${name}"?\n\nThe project's settings are deleted. Its existing backups stay in storage until the keep rules remove them.`)) return;
    try { await api(`/projects/${encodeURIComponent(name)}`, { method: 'DELETE' }); pushToast(`${name} removed`); go('/'); } catch (e) { pushToast(e.message, 'error'); }
  };
  const download = (id, part) => {
    setDownloading(`${id}:${part}`);
    pushToast('Preparing the zip. Large backups take a while.');
    const a = document.createElement('a');
    a.href = `/api/snapshots/${id}/download?part=${part}`;
    a.click();
    setTimeout(() => setDownloading(null), 4000);
  };

  return html`
    <a class="back" href="#/">Back to all projects</a>
    <div class="page-head">
      <div>
        <h1>${p.name}</h1>
        <div class="sub">${p.folder}</div>
      </div>
      <div class="actions">
        <button class="primary" onClick=${runNow} disabled=${busy}>${busy ? 'Backup queued' : 'Run backup now'}</button>
        <a class="btn" href=${`#/p/${encodeURIComponent(name)}/edit`}>Edit</a>
        <button class="danger" onClick=${remove}>Remove</button>
      </div>
    </div>
    ${data.repoError ? html`<div class="error-box" style="margin-top:16px">Can't read snapshots: ${data.repoError}</div>` : null}
    <div class="stats">
      <div><b>${latest ? ago(latest.time) : 'never'}</b><span>last backup</span></div>
      <div><b>${latest ? bytes(latest.size) : '–'}</b><span>project size</span></div>
      <div><b>${snapshots.length}</b><span>snapshots kept</span></div>
      <div><b>${p.enabled ? (nextRun ? inFuture(nextRun) : '–') : 'paused'}</b><span>${p.schedule ? describeCron(p.schedule) : 'next backup (default schedule)'}</span></div>
    </div>

    <section class="section">
      <header><h2>Snapshots</h2><span class="hint">Each one is a full restorable copy. Only changed data is stored.</span></header>
      <div class="panel table-wrap">
        ${snapshots.length ? html`
          <table>
            <thead><tr><th>Taken</th><th>Git</th><th class="num">Size</th><th class="num hide-sm">Files</th><th class="hide-sm">Kept as</th><th></th></tr></thead>
            <tbody>
              ${snapshots.map((s) => html`
                <tr>
                  <td title=${s.id}>${dateTime(s.time)}</td>
                  <td>${s.git ? html`<code>${s.git.slice(0, 7)}</code>` : html`<span class="hint">–</span>`}</td>
                  <td class="num">${bytes(s.size)}</td>
                  <td class="num hide-sm">${s.files.toLocaleString()}</td>
                  <td class="hide-sm"><span class="keep">${s.keep.map((k) => html`<span>${k.replace(/-\d+$/, '')}</span>`)}</span></td>
                  <td class="num">
                    <span class="inline" style="justify-content:flex-end">
                      <button class="quiet" disabled=${!!downloading} onClick=${() => download(s.id, 'project')} title="Only the project folder">Project zip</button>
                      <button class="quiet" disabled=${!!downloading} onClick=${() => download(s.id, 'all')} title="Project, extra files and backup details">Full zip</button>
                    </span>
                  </td>
                </tr>`)}
            </tbody>
          </table>` : html`<div class="empty">No snapshots yet. The first one is created on the next run, or <a href="#" onClick=${(e) => { e.preventDefault(); runNow(); }}>run a backup now</a>.</div>`}
      </div>
    </section>

    <section class="section">
      <header><h2>Runs</h2><span class="hint">Select a run to see its full log.</span></header>
      <${RunTable} runs=${runs} onOpen=${setOpenRun} />
    </section>

    <section class="section">
      <header><h2>What gets backed up</h2></header>
      <div class="panel" style="padding:16px;display:grid;gap:10px;font-size:14px">
        <div>Everything in <code>${p.folder}</code> that git doesn't ignore, including the <code>.git</code> folder.</div>
        ${p.include.length ? html`<div class="path-line">Always included: <${Paths} items=${p.include} /></div>` : null}
        ${p.exclude.length ? html`<div class="path-line">Left out: <${Paths} items=${p.exclude} /></div>` : null}
        ${p.extras.length ? html`<div class="path-line">Extra files: <${Paths} items=${p.extras} /></div>` : null}
      </div>
    </section>
    ${openRun ? html`<${RunDrawer} project=${name} id=${openRun} onClose=${() => setOpenRun(null)} />` : null}`;
}

function Paths({ items }) {
  return html`<span class="paths">${items.map((x) => html`<code class="path">${x}</code>`)}</span>`;
}

function RunTable({ runs, onOpen }) {
  if (!runs.length) return html`<div class="panel empty">No runs yet.</div>`;
  return html`
    <div class="panel table-wrap">
      <table>
        <thead><tr><th>Result</th><th>Started</th><th class="hide-sm">How</th><th class="num hide-sm">Took</th><th>Summary</th></tr></thead>
        <tbody>
          ${runs.map((r) => html`
            <tr class="clickable" tabindex="0" onClick=${() => onOpen(r.id)} onKeyDown=${(e) => e.key === 'Enter' && onOpen(r.id)}>
              <td><span class="inline"><span class=${`dot ${r.status}`}></span>${STATUS_WORD[r.status]}</span></td>
              <td title=${dateTime(r.startedAt)}>${ago(r.startedAt)}</td>
              <td class="hide-sm">${TRIGGER_WORD[r.trigger] ?? r.trigger}</td>
              <td class="num hide-sm">${duration(r.durationMs)}</td>
              <td style="max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title=${r.message}>${r.message}</td>
            </tr>`)}
        </tbody>
      </table>
    </div>`;
}

function RunDrawer({ project, id, onClose }) {
  const [run, error] = usePoll(() => api(`/runs/${encodeURIComponent(project)}/${id}`), 3000, [project, id]);
  const closeRef = useRef();
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e) => e.key === 'Escape' && onClose();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  return html`
    <div class="drawer-bg" onClick=${onClose}></div>
    <aside class="drawer" role="dialog" aria-modal="true" aria-label="Run log">
      <header>
        ${run ? html`<span class=${`dot ${run.status}`}></span>` : null}
        <h3>${run ? `${run.kind === 'verify' ? 'Storage check' : 'Backup'}: ${STATUS_WORD[run.status]}` : 'Loading…'}</h3>
        <button ref=${closeRef} onClick=${onClose}>Close</button>
      </header>
      ${error ? html`<div class="error-box" style="margin:16px">${error}</div>` : null}
      ${run ? html`
        <div class="meta">
          <span>${dateTime(run.startedAt)}, ${TRIGGER_WORD[run.trigger] ?? run.trigger}${run.durationMs != null ? `, took ${duration(run.durationMs)}` : ''}</span>
          ${run.snapshotId ? html`<span>Snapshot <code>${run.snapshotId}</code></span>` : null}
          ${run.stats ? html`<span>${run.stats.files.toLocaleString()} files, ${bytes(run.stats.bytes)}; ${run.stats.uploadedFiles.toLocaleString()} new or changed</span>` : null}
        </div>
        <pre class="log">${run.log.map((l) => html`<div class=${l.level}><time>${new Date(l.t).toLocaleTimeString()}</time>${l.msg}</div>`)}</pre>` : null}
    </aside>`;
}

// ---------------------------------------------------------------- editor

const BLANK = { name: '', folder: '', include: [], exclude: [], extras: [], schedule: null, enabled: true };

function Editor({ name }) {
  const editing = Boolean(name);
  const [p, setP] = useState(editing ? null : BLANK);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [folderCheck, setFolderCheck] = useState(null);

  useEffect(() => {
    if (editing) api(`/projects/${encodeURIComponent(name)}`).then((d) => setP(d.project)).catch((e) => setError(e.message));
  }, [name]);

  useEffect(() => {
    if (!p?.folder?.startsWith('/')) { setFolderCheck(null); return; }
    const t = setTimeout(() => {
      api(`/check-path?path=${encodeURIComponent(p.folder)}`).then(setFolderCheck).catch(() => setFolderCheck(null));
    }, 300);
    return () => clearTimeout(t);
  }, [p?.folder]);

  if (!p) return error ? html`<div class="error-box">${error}</div>` : html`<p class="skeleton">Loading…</p>`;
  const set = (patch) => { setP({ ...p, ...patch }); setPreview(null); };
  const clean = () => ({
    ...p,
    name: p.name.trim(),
    folder: p.folder.trim().replace(/(.)\/+$/, '$1'),
    include: p.include.map((x) => x.trim()).filter(Boolean),
    exclude: p.exclude.map((x) => x.trim()).filter(Boolean),
    extras: p.extras.map((x) => x.trim()).filter(Boolean),
  });

  const runPreview = async () => {
    setPreviewing(true);
    setError(null);
    try { setPreview(await api('/preview', { method: 'POST', body: clean() })); } catch (e) { setError(e.message); } finally { setPreviewing(false); }
  };
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const body = clean();
      if (editing) await api(`/projects/${encodeURIComponent(name)}`, { method: 'PUT', body });
      else await api('/projects', { method: 'POST', body });
      pushToast(editing ? 'Project saved' : `${body.name} added. The first backup is starting.`);
      go(`/p/${encodeURIComponent(body.name)}`);
    } catch (err) { setError(err.message); } finally { setSaving(false); }
  };

  return html`
    <a class="back" href=${editing ? `#/p/${encodeURIComponent(name)}` : '#/'}>${editing ? `Back to ${name}` : 'Back to all projects'}</a>
    <div class="page-head" style="margin-bottom:28px"><h1>${editing ? `Edit ${name}` : 'Add a project'}</h1></div>
    <form class="form" onSubmit=${save}>
      <div class="field">
        <label for="f-name">Name</label>
        <input id="f-name" value=${p.name} disabled=${editing} onInput=${(e) => set({ name: e.target.value.toLowerCase() })} placeholder="shop-api" required pattern="[a-z0-9][a-z0-9_\\-]{0,62}" />
        <p class="help">${editing ? "The name can't change because existing backups are labelled with it." : 'Lowercase letters, digits, - and _. Backups are labelled with this name.'}</p>
      </div>

      <div class="field">
        <label for="f-folder">Project folder</label>
        <input id="f-folder" class="mono-input" value=${p.folder} onInput=${(e) => set({ folder: e.target.value })} placeholder="/srv/shop-api" required aria-invalid=${folderCheck && !folderCheck.isDir ? 'true' : 'false'} />
        ${folderCheck ? html`<span class=${`check ${folderCheck.isDir ? 'good' : 'bad'}`}>${!folderCheck.exists ? 'This folder does not exist on the server.' : !folderCheck.isDir ? 'This is a file, not a folder.' : folderCheck.isGit ? 'Git repository found. Ignored files are skipped; the .git folder is included.' : 'Folder found. Not a git repository, so .gitignore files (if any) decide what is skipped.'}</span>` : null}
      </div>

      <${ListField} id="include" label="Always include" help="Files or folders inside the project to back up even when .gitignore skips them, like .env or uploads/. Wildcards such as config/*.local.json work." placeholder=".env" values=${p.include} onChange=${(include) => set({ include })} />
      <${ListField} id="exclude" label="Leave out" help="Files or folders to skip on top of .gitignore, like *.log or tmp/. Always include wins over this." placeholder="*.log" values=${p.exclude} onChange=${(exclude) => set({ exclude })} />
      <${ListField} id="extras" label="Extra files outside the project" help="Absolute paths, like the nginx site or systemd unit for this project. They are stored with their full path so you know where they go back." placeholder="/etc/systemd/system/shop-api.service" values=${p.extras} onChange=${(extras) => set({ extras })} />

      <label class="toggle"><input type="checkbox" checked=${p.enabled} onChange=${(e) => set({ enabled: e.target.checked })} /> Back up this project on schedule</label>

      <${ScheduleField} value=${p.schedule} disabled=${!p.enabled} onChange=${(schedule) => set({ schedule })} />

      ${error ? html`<div class="error-box">${error}</div>` : null}
      ${preview ? html`<${PreviewPanel} preview=${preview} />` : null}

      <div class="form-actions">
        <button class="primary" disabled=${saving}>${saving ? 'Saving…' : editing ? 'Save changes' : 'Add project'}</button>
        <button type="button" onClick=${runPreview} disabled=${previewing || !p.folder}>${previewing ? 'Checking files…' : 'Preview what gets backed up'}</button>
        <a class="btn" href=${editing ? `#/p/${encodeURIComponent(name)}` : '#/'}>Cancel</a>
      </div>
    </form>`;
}

function ListField({ id, label, help, placeholder, values, onChange }) {
  const rows = values.length ? values : [''];
  const update = (i, v) => onChange(rows.map((x, j) => (j === i ? v : x)));
  const remove = (i) => onChange(rows.filter((_, j) => j !== i));
  return html`
    <div class="field">
      <span class="label" id=${`${id}-label`}>${label}</span>
      <p class="help">${help}</p>
      <div class="list" role="group" aria-labelledby=${`${id}-label`}>
        ${rows.map((v, i) => html`
          <div class="list-row">
            <input class="mono-input" value=${v} placeholder=${i === 0 ? placeholder : ''} aria-label=${`${label} ${i + 1}`} onInput=${(e) => update(i, e.target.value)} />
            ${rows.length > 1 || v ? html`<button type="button" class="quiet" aria-label=${`Remove ${v || 'row'}`} onClick=${() => remove(i)}>Remove</button>` : null}
          </div>`)}
      </div>
      <div><button type="button" class="quiet" onClick=${() => onChange([...rows, ''])}>Add another</button></div>
    </div>`;
}

function ScheduleField({ value, onChange, label = 'Schedule', allowDefault = true, disabled = false }) {
  const mode = value == null ? 'default'
    : /^\d+ \d+ \* \* \*$/.test(value) ? 'daily'
    : /^\d+ \d+ \* \* [0-6]$/.test(value) ? 'weekly'
    : /^0 \*\/\d+ \* \* \*$/.test(value) ? 'hours' : 'custom';
  const timed = /^(\d+) (\d+) \* \* (\*|[0-6])$/.exec(value ?? '');
  const time = timed ? `${timed[2].padStart(2, '0')}:${timed[1].padStart(2, '0')}` : '03:00';
  const weekday = timed && timed[3] !== '*' ? timed[3] : '0';
  const setTime = (v, dow) => { const [h, m] = v.split(':'); if (h && m) onChange(`${+m} ${+h} * * ${dow}`); };
  const hours = /^0 \*\/(\d+)/.exec(value ?? '')?.[1] ?? '6';
  const pick = (m) => {
    if (m === 'default') onChange(null);
    if (m === 'daily') onChange('0 3 * * *');
    if (m === 'weekly') onChange('0 5 * * 0');
    if (m === 'hours') onChange('0 */6 * * *');
    if (m === 'custom') onChange(value ?? '0 3 * * *');
  };
  return html`
    <div class=${`field ${disabled ? 'is-disabled' : ''}`}>
      <span class="label">${label}</span>
      <div class="seg" role="group">
        ${allowDefault ? html`<button type="button" disabled=${disabled} aria-pressed=${mode === 'default'} onClick=${() => pick('default')}>Default</button>` : null}
        <button type="button" disabled=${disabled} aria-pressed=${mode === 'daily'} onClick=${() => pick('daily')}>Daily</button>
        <button type="button" disabled=${disabled} aria-pressed=${mode === 'weekly'} onClick=${() => pick('weekly')}>Weekly</button>
        <button type="button" disabled=${disabled} aria-pressed=${mode === 'hours'} onClick=${() => pick('hours')}>Every few hours</button>
        <button type="button" disabled=${disabled} aria-pressed=${mode === 'custom'} onClick=${() => pick('custom')}>Custom</button>
      </div>
      ${disabled ? html`<p class="help">Scheduled backups are off for this project. You can still run it by hand.</p>` : null}
      ${mode === 'default' && !disabled ? html`<p class="help">Uses the default schedule from Settings.</p>` : null}
      ${mode === 'daily' ? html`<div class="inline"><span>Every day at</span><input type="time" disabled=${disabled} value=${time} style="width:auto" onInput=${(e) => setTime(e.target.value, '*')} /></div>` : null}
      ${mode === 'weekly' ? html`<div class="inline"><span>Every</span>
        <select disabled=${disabled} value=${weekday} onChange=${(e) => setTime(time, e.target.value)}>${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((d, i) => html`<option value=${String(i)}>${d}</option>`)}</select>
        <span>at</span><input type="time" disabled=${disabled} value=${time} style="width:auto" onInput=${(e) => setTime(e.target.value, weekday)} /></div>` : null}
      ${mode === 'hours' ? html`<div class="inline"><span>Every</span><input type="number" disabled=${disabled} min="1" max="23" value=${hours} style="width:80px" onInput=${(e) => { const n = Math.min(23, Math.max(1, +e.target.value || 1)); onChange(`0 */${n} * * *`); }} /><span>hours</span></div>` : null}
      ${mode === 'custom' ? html`<input class="mono-input" disabled=${disabled} value=${value} onInput=${(e) => onChange(e.target.value)} placeholder="0 3 * * *" /><p class="help">Cron format: minute hour day-of-month month day-of-week. ${describeCron(value ?? '')}</p>` : null}
    </div>`;
}

function PreviewPanel({ preview }) {
  const max = Math.max(1, ...preview.folders.map((f) => f.size));
  return html`
    <div class="panel preview">
      <h3>${preview.files.toLocaleString()} files, ${bytes(preview.bytes)}${preview.git ? html` from git branch <code>${preview.git.branch}</code> at <code>${preview.git.hash.slice(0, 7) || 'no commits'}</code>` : ''}</h3>
      ${preview.warnings.length ? html`<div class="info-box">${preview.warnings.map((w) => html`<div>${w}</div>`)}</div>` : null}
      ${preview.sqlite.length ? html`<div class="path-line">SQLite databases, copied safely while the app keeps running: <${Paths} items=${preview.sqlite.map((p) => p.replace(/^project\//, ''))} /></div>` : null}
      <div>
        <div class="hint" style="font-size:13px;margin-bottom:6px">Biggest folders</div>
        <div class="bars">${preview.folders.slice(0, 12).map((f) => html`<div class="bar" style=${`--w:${Math.max(1, (f.size / max) * 100)}%`}><span title=${f.path}>${f.path}</span><em>${bytes(f.size)}, ${f.files.toLocaleString()} files</em></div>`)}</div>
      </div>
      <div>
        <div class="hint" style="font-size:13px;margin-bottom:6px">Biggest files</div>
        <div class="bars">${preview.largest.slice(0, 8).map((f) => html`<div class="bar" style="--w:0"><span title=${f.path}>${f.path}</span><em>${bytes(f.size)}</em></div>`)}</div>
      </div>
    </div>`;
}

// ---------------------------------------------------------------- settings

function SettingsPage() {
  const [s, setS] = useState(null);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [verifyRuns, , reloadVerify] = usePoll(() => api('/verify/runs'), 5000);
  const [openRun, setOpenRun] = useState(null);

  useEffect(() => { api('/settings').then(setS).catch((e) => setError(e.message)); }, []);
  if (!s) return error ? html`<div class="error-box">${error}</div>` : html`<p class="skeleton">Loading…</p>`;

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try { setS(await api('/settings', { method: 'PUT', body: s })); pushToast('Settings saved'); } catch (err) { setError(err.message); } finally { setSaving(false); }
  };
  const verifyNow = async () => {
    try { const r = await api('/verify', { method: 'POST' }); pushToast(r.result === 'duplicate' ? 'A storage check is already queued' : 'Storage check queued'); reloadVerify(); } catch (e) { pushToast(e.message, 'error'); }
  };
  const ret = (k, v) => setS({ ...s, retention: { ...s.retention, [k]: Math.max(0, Math.floor(+v || 0)) } });
  const RET = [['latest', 'Latest'], ['hourly', 'Hourly'], ['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['annual', 'Yearly']];

  return html`
    <div class="page-head" style="margin-bottom:28px"><h1>Settings</h1></div>
    <form class="form" onSubmit=${save}>
      <${ScheduleField} label="Default backup schedule" allowDefault=${false} value=${s.schedule} onChange=${(schedule) => setS({ ...s, schedule })} />

      <div class="field">
        <span class="label">How many backups to keep</span>
        <p class="help">For each project, keep the newest backup of each of the last N hours, days, weeks, months and years, plus the latest N overall. Older backups are removed automatically.</p>
        <div class="grid-6">
          ${RET.map(([k, l]) => html`<label>${l}<input type="number" min=${k === 'latest' ? 1 : 0} value=${s.retention[k]} onInput=${(e) => ret(k, e.target.value)} /></label>`)}
        </div>
      </div>

      <${ScheduleField} label="Storage check schedule" allowDefault=${false} value=${s.verifySchedule} onChange=${(verifySchedule) => setS({ ...s, verifySchedule })} />
      <div class="field">
        <label for="vp">Share of files to re-download and check</label>
        <div class="inline"><input id="vp" type="number" min="0.1" max="100" step="0.1" value=${s.verifyPercent} style="width:100px" onInput=${(e) => setS({ ...s, verifyPercent: +e.target.value })} /><span>% of all stored files, picked at random each time</span></div>
      </div>

      <div class="field">
        <label for="sd">Warn when a project shrinks by</label>
        <div class="inline"><input id="sd" type="number" min="0" max="100" value=${s.sizeDropAlertPercent} style="width:100px" onInput=${(e) => setS({ ...s, sizeDropAlertPercent: +e.target.value })} /><span>% or more since its previous backup (0 turns this off)</span></div>
      </div>

      ${error ? html`<div class="error-box">${error}</div>` : null}
      <div class="form-actions"><button class="primary" disabled=${saving}>${saving ? 'Saving…' : 'Save settings'}</button></div>
    </form>

    <section class="section">
      <header><h2>Storage checks</h2><button onClick=${verifyNow}>Check storage now</button></header>
      ${verifyRuns ? html`<${RunTable} runs=${verifyRuns} onOpen=${setOpenRun} />` : null}
    </section>
    ${openRun ? html`<${RunDrawer} project="_verify" id=${openRun} onClose=${() => setOpenRun(null)} />` : null}`;
}

render(html`<${App} />`, document.getElementById('app'));
