<script>
  // Reading lists: personal, ordered, cross-series runs of issues — hand-built
  // (from the volume page's "Add to list") or imported from a ComicVine story
  // arc. Two-pane master-detail; a selected list rides ?list=<id>.
  import { goBack, navigate, route, setQuery } from '../lib/router.svelte.js';
  import { apiGet, apiGetOk, apiPost, apiPatch, apiDelete, apiPostText, errorText } from '../lib/api.js';
  import LoadError from './LoadError.svelte';
  import { notify } from '../lib/toasts.svelte.js';
  import { confirmDialog, inputDialog } from './DialogModal.svelte';
  import { issueActions, issueActionsTick, issueCoverProviders } from '../lib/plugins.svelte.js';
  import { can, isTrusted } from '../lib/auth.svelte.js';
  import { fmt, windowRange, latestGuard, measureGrid } from '../lib/util.js';
  import { arcModel, arcTicks, arcStatus, pickResume } from '../lib/arcs.js';
  import { t } from '../lib/i18n.svelte.js';
  import Cover from './Cover.svelte';
  import Icon from '../lib/Icon.svelte';

  let { active = false } = $props();
  let lists = $state([]);
  // Read state, from the reader plugin. `null` means we have not been told —
  // which is different from "nothing read", and the difference matters: with
  // no reader installed the screens fall back to owned/total rather than
  // inventing progress they cannot know.
  let arcProgress = $state(null);   // { [listId]: { total, read, in_progress, last_read_at, next } }
  let readStates = $state(null);    // { [cvIssueId]: { page, pages, completed } }
  const hasReader = $derived(arcProgress !== null);
  let det = $state(null);
  let loaded = $state(false);
  // arc import
  let arcQ = $state('');
  let arcResults = $state(null); // null = closed panel, [] = searched + empty
  let arcBusy = $state(false);
  // CBL import: a file of the user's own, or one from the community catalog
  let cblOpen = $state(false);
  let cblBusy = $state(false);
  let cblFiles = $state(null);   // null = not loaded yet
  let cblErr = $state('');
  let cblDir = $state([]);       // folder path within the catalog
  let cblQ = $state('');
  let cblResult = $state(null);  // last import summary (shows what couldn't be matched)
  let cblPage = $state(8);       // how many list cards are shown ("Show more" grows it)
  let cblDrag = $state(false);   // a file is being dragged over the drop zone
  let cblPreview = $state(null); // { name, total, owned, withIds, books, path | xml } — shown before importing
  let cblPreviewBusy = $state(false);
  let cblPrevPage = $state(60);
  let cblPrevFilter = $state('all');   // all | missing | noid | owned
  let cblPrevGroup = $state(true);     // collapse consecutive same-series runs

  const listId = $derived.by(() => Number(new URLSearchParams(route.search).get('list')) || null);
  const arcOpen = $derived(arcResults !== null && !listId);
  const cblShown = $derived(cblOpen && !listId);
  // "[Marvel] (2006-02) Civil War (Official).cbl" → "Civil War (Official)"
  const cblPretty = (p) => p.split('/').pop().replace(/\.cbl$/i, '').replace(/^\[[^\]]*\]\s*/, '').replace(/^\(\d{4}(?:-\d{2})?(?:-\d{2})?\)\s*/, '');
  const CBL_PAGE = 8;
  // Publisher accent for top-level folders and list tiles (theme tokens where
  // one fits; violet is this page's existing arc accent, orange has no token).
  const CBL_TONE = { Marvel: 'var(--red)', DC: 'var(--cyan)', Image: 'var(--green)', 'Dark Horse': 'var(--amber)', Vertigo: '#a78bfa', Valiant: '#ff8f3d' };
  const cblTone = (pub) => CBL_TONE[pub] || 'var(--faint)';
  // "Marvel/Events/Civil War/[Marvel] (2006-02) Civil War (Official).cbl" →
  // publisher from the [..] prefix, date from (YYYY-MM), title via cblPretty,
  // folders by splitting the path. All derived client-side; the API is just paths.
  const cblParse = (p) => {
    const base = p.split('/').pop().replace(/\.cbl$/i, '');
    const segs = p.split('/');
    // Some lists put a year range in the brackets instead of the publisher
    // ("[2007-2009] Secret Invasion …"); a bracket that starts with a year is
    // a date, and the publisher is then the top-level folder.
    const tag = (base.match(/^\[([^\]]*)\]/) || [, ''])[1];
    const tagIsDate = /^\d{4}/.test(tag);
    return {
      path: p, title: cblPretty(base), dir: segs.slice(0, -1),
      publisher: (!tagIsDate && tag) || segs[0] || 'Other',
      date: (base.match(/\((\d{4}(?:-\d{2})?)\)/) || [, ''])[1] || (tagIsDate ? tag : ''),
    };
  };
  const cblAll = $derived((cblFiles || []).map(cblParse));
  const cblSearching = $derived(!!cblQ.trim());
  // Catalog lists already imported: their list rows carry the repo path as `source`.
  const cblImported = $derived(new Set(lists.map((l) => l.source).filter(Boolean)));
  const cblInDir = (c) => cblDir.every((seg, i) => c.dir[i] === seg);
  // Sub-folders at the current level (none while searching — search flattens).
  const cblFolders = $derived.by(() => {
    if (cblSearching) return [];
    const map = new Map();
    for (const c of cblAll) {
      if (!cblInDir(c)) continue;
      const next = c.dir[cblDir.length];
      if (next == null) continue;
      const e = map.get(next) || { name: next, lists: 0, subs: new Set() };
      e.lists++;
      if (c.dir[cblDir.length + 1] != null) e.subs.add(c.dir[cblDir.length + 1]);
      map.set(next, e);
    }
    return [...map.values()].sort((a, b) => b.lists - a.lists).map((e) => ({
      name: e.name, lists: e.lists, subs: e.subs.size,
      tone: cblDir.length === 0 ? cblTone(e.name) : '#a78bfa',
    }));
  });
  // Lists at exactly this level when browsing; anywhere in the tree when searching.
  const cblHits = $derived.by(() => {
    if (cblSearching) {
      const words = cblQ.trim().toLowerCase().split(/\s+/);
      return cblAll.filter((c) => { const hay = (c.title + ' ' + c.dir.join(' ')).toLowerCase(); return words.every((w) => hay.includes(w)); });
    }
    return cblAll.filter((c) => c.dir.length === cblDir.length && cblInDir(c));
  });
  const cblVisible = $derived(cblHits.slice(0, cblPage));
  // Preview figures. `missing` = matched by id but not owned — the number that
  // answers "what will I get?"; `noId` books will be matched by name on import.
  const cblPrevNoId = $derived(cblPreview ? cblPreview.total - cblPreview.withIds : 0);
  const cblPrevMissing = $derived(cblPreview ? Math.max(0, cblPreview.total - cblPreview.owned - cblPrevNoId) : 0);
  const cblPrevFiltered = $derived.by(() => {
    if (!cblPreview) return [];
    const f = cblPrevFilter;
    return cblPreview.books.filter((b) => f === 'all' ? true : f === 'missing' ? (!b.owned && b.hasId) : f === 'noid' ? !b.hasId : b.owned);
  });
  // Group CONSECUTIVE same-series runs only — that's how CBL lists are built,
  // and it never reorders the reading order (each row keeps its number).
  const cblPrevRuns = $derived.by(() => {
    const runs = [];
    for (const b of cblPrevFiltered.slice(0, cblPrevPage)) {
      const key = b.series + '|' + (b.volume || '');
      const last = runs[runs.length - 1];
      if (cblPrevGroup && last && last.key === key) last.books.push(b);
      else runs.push({ key, series: b.series, volume: b.volume, books: [b] });
    }
    return runs.map((r) => ({
      ...r, owned: r.books.filter((b) => b.owned).length,
      range: r.books.length > 1 ? `#${r.books[0].number}–${r.books[r.books.length - 1].number}` : `#${r.books[0].number}`,
    }));
  });
  const cblState = (b) => (b.owned ? 'owned' : b.hasId ? 'missing' : 'byname');

  // The reader plugin owns read state; core never touches its tables. Both
  // calls are best-effort — a 404 just means the plugin is not installed.
  async function refreshProgress() {
    try {
      const [prog, st] = await Promise.all([
        apiGet('/api/reader/lists-progress').catch(() => null),
        apiGet('/api/reader/state').catch(() => null),
      ]);
      arcProgress = prog && !prog.error ? (prog.lists || {}) : null;
      readStates = st && !st.error ? (st.states || {}) : null;
    } catch { arcProgress = null; readStates = null; }
  }

  // Last request wins: switching lists A → B quickly must never leave A's
  // detail showing under B. A failed list load says so (with a retry) rather
  // than reading as an empty or missing list; the rail keeps its last good set.
  const refreshSeq = latestGuard();
  let detError = $state('');
  async function refresh() {
    const isLatest = refreshSeq();
    const want = listId;
    const [r, d] = await Promise.all([
      apiGetOk('/api/lists').catch((e) => ({ failed: errorText(e) })),
      want ? apiGetOk('/api/lists/' + want).catch((e) => ({ failed: errorText(e) })) : null,
    ]);
    if (!isLatest()) return;
    if (!r.failed) { lists = r.lists || []; loaded = true; }
    if (!want) { det = null; detError = ''; }
    else if (d.failed) { if (det?.id !== want) det = null; detError = d.failed; }
    else { det = d; detError = ''; }
    refreshProgress();
  }
  $effect(() => { if (active) { void listId; refresh(); } });

  // Rows in the shape plugin issue-actions expect ({owned, corrupt,
  // cv_issue_id, number}) so the reader's ▶/✓ buttons and covers just work.
  const rows = $derived((det?.items || []).map((it) => ({
    ...it,
    number: it.issue_number,
    owned: !!it.owned,
    corrupt: !!it.corrupt,
  })));
  const ownedCount = $derived(rows.filter((r) => r.owned).length);
  const missing = $derived(rows.filter((r) => !r.owned && r.series_id));

  // ---- the arc model -----------------------------------------------------
  // A list is a run you read through, so what matters is where you are in it.
  // The rules live in lib/arcs.js; this page just renders them.
  const arc = $derived(arcModel(rows, hasReader ? (readStates || {}) : null));
  // Progress is READ progress when we know it, and ownership only as a stated
  // fallback — never one labelled as the other.
  const detPct = $derived(rows.length
    ? Math.round(((hasReader ? arc.readCount : ownedCount) / rows.length) * 100)
    : 0);
  const seriesCount = $derived(new Set(rows.map((r) => r.series_id || 's:' + r.series_title).filter(Boolean)).size);

  // Per-arc progress for the index. Keyed by list id; absent when the reader
  // plugin is not installed, in which case the cards show owned/total only.
  const progOf = (l) => (arcProgress ? arcProgress[String(l.id)] || null : null);
  const ticks = (l) => arcTicks(progOf(l)?.read ?? 0, progOf(l)?.total ?? l.items ?? 0);
  // Resume across arcs, pinned above the index.
  const resumeArc = $derived(pickResume(lists, arcProgress));
  /* ---- windowing -------------------------------------------------------
     A list is as long as someone cares to make it, and adding whole series
     from the Library makes four-figure lists a couple of clicks (2000 AD is
     2,492 issues by itself). Rendering every row cost 134k DOM elements and
     two and a half seconds to first paint, so past a threshold only the rows
     near the viewport are mounted and the rest are spacers — the same
     treatment a long series page gets. */
  const VIRTUAL_MIN = 200;
  const OVERSCAN = 6;
  let scroller = $state(null);    // .listx__scroll — the scrolling container
  let itemsEl = $state(null);     // .listx__items
  let scrollTop = $state(0);
  let viewH = $state(800);
  let stride = $state(64);        // row height incl. gap, measured
  const virtual = $derived(rows.length > VIRTUAL_MIN);
  const range = $derived.by(() => {
    const n = rows.length;
    if (!virtual) return { start: 0, end: n, padTop: 0, padBottom: 0 };
    const listTop = (itemsEl && scroller)
      ? itemsEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scrollTop
      : 0;
    return windowRange({ n, cols: 1, stride, viewH, scrollTop, listTop, overscan: OVERSCAN });
  });
  let raf = 0;
  function onListScroll() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; if (scroller) scrollTop = scroller.scrollTop; });
  }
  function measureRows() {
    if (scroller) viewH = scroller.clientHeight || viewH;
    const m = measureGrid(itemsEl?.querySelectorAll('.listx__item'));
    if (m?.stride) stride = m.stride;
  }
  $effect(() => { void rows; void itemsEl; measureRows(); });
  $effect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => measureRows();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  });

  const coverOf = (i) => {
    for (const fn of issueCoverProviders) { const u = fn(i); if (u) return u; }
    return i.image_url || null;
  };

  // Open an issue through the reader plugin's own action, so the reader owns
  // reading and this page stays out of it. The arc id rides along so the
  // reader can offer the next issue in the run when this one finishes.
  function readerAction() {
    return issueActions.find((a) => a.id === 'reader') || null;
  }
  function openInReader(r) {
    const a = readerAction();
    if (!a) return notify(t('listsPage.readerMissing'), 'info');
    a.run({ ...r, arc_id: listId }, null);
  }
  function continueArc() {
    if (arc.nextReadable) openInReader(arc.nextReadable);
  }

  async function createList() {
    const name = await inputDialog({ title: t('listsPage.newList'), placeholder: t('listsPage.newListPlaceholder'), confirmLabel: t('listsPage.create') });
    if (!name) return;
    const r = await apiPost('/api/lists', { name });
    if (r.error) return notify(r.error, 'error');
    setQuery({ list: r.id });
    refresh();
  }
  // Publish/unpublish. Gated on lists.share: sharing puts a list in front of
  // every user, so it isn't something any account can do.
  async function toggleShared(l) {
    const next = !l.public;
    const r = await apiPost(`/api/lists/${l.id}/public`, { public: next });
    if (r.error) return notify(r.error, 'error');
    l.public = next;
    notify(t(next ? 'listsPage.sharedToast' : 'listsPage.unsharedToast'), 'ok');
    refresh(); // was a call to an undefined load(): threw after every share toggle
  }

  async function renameList(l) {
    const name = await inputDialog({ title: t('listsPage.renameList'), value: l.name, confirmLabel: t('common.rename') });
    if (!name || name === l.name) return;
    const r = await apiPatch('/api/lists/' + l.id, { name });
    if (r.error) return notify(r.error, 'error');
    refresh();
  }
  async function deleteList(l) {
    if (!(await confirmDialog({
      title: t('listsPage.deleteTitle', { name: l.name }),
      message: t('listsPage.deleteMessage'),
      confirmLabel: t('common.delete'), danger: true,
    }))) return;
    const r = await apiDelete('/api/lists/' + l.id);
    if (r.error) return notify(r.error, 'error');
    if (listId === l.id) setQuery({ list: null });
    refresh();
  }

  async function removeItem(it) {
    const r = await apiDelete(`/api/lists/${det.id}/items/${it.cv_issue_id}`);
    if (r?.error) return notify(r.error, 'error');
    refresh();
  }
  async function move(idx, dir) {
    const order = rows.map((r) => r.cv_issue_id);
    const [x] = order.splice(idx, 1);
    order.splice(idx + dir, 0, x);
    const r = await apiPatch('/api/lists/' + det.id, { order });
    if (r.error) return notify(r.error, 'error');
    refresh();
  }

  // Add the item's volume to the library (arc imports reference series we
  // may not track yet). Server-side this is a library.manage mutation — the
  // button only renders for roles that hold it.
  let addingSeries = $state(0); // cv_series_id in flight
  async function addSeries(it) {
    addingSeries = it.cv_series_id;
    // Every issue of that volume on THIS list is what the user is after — with
    // "only the issues that were asked for" on, that's all that gets queued.
    const cvIssueIds = rows.filter((x) => x.cv_series_id === it.cv_series_id && x.cv_issue_id).map((x) => x.cv_issue_id);
    const r = await apiPost('/api/collection/add-cv', { comicvineId: it.cv_series_id, cvIssueIds, reason: `list:${det.id}` });
    addingSeries = 0;
    if (r.error) return notify(r.error, 'error');
    const queued = r.queued ? (r.scope === 'requested'
      ? t('listsPage.queuedFromList', { count: r.queued })
      : t('listsPage.queuedMissing', { count: r.queued }))
      : r.picked ? t('listsPage.wantingFromList', { count: r.picked }) : '';
    notify(t('listsPage.addedSeriesToast', { name: it.series_title || t('listsPage.seriesFallback'), queued }), 'ok');
    refresh(); // every item of that series resolves its series_id now
  }

  // Want the whole list: issues of series already in the library are picked,
  // series that aren't get added unmonitored with their issues picked — so
  // automation goes after exactly the list, nothing more.
  const wantable = $derived(rows.filter((r) => !r.owned && r.cv_issue_id && r.cv_series_id));
  let wanting = $state(false);
  async function wantList() {
    if (!wantable.length || wanting) return;
    const unadded = new Set(wantable.filter((r) => !r.series_id).map((r) => r.cv_series_id)).size;
    if (!(await confirmDialog({
      title: t('listsPage.wantTitle', { count: wantable.length }),
      message: (unadded ? t('listsPage.wantUnadded', { count: unadded }) : '') + t('listsPage.wantMessage'),
      confirmLabel: t('listsPage.wantThem'),
    }))) return;
    wanting = true;
    let r;
    try { r = await apiPost(`/api/lists/${det.id}/want`, {}); } catch { r = { error: t('listsPage.cantReach') }; }
    wanting = false;
    if (r?.error) return notify(r.error, 'error');
    notify(t('listsPage.wantingToast', {
      issues: t('common.nIssues', { count: fmt(r.issues) }),
      added: r.added ? t('listsPage.wantingAdded', { count: fmt(r.added) }) : '',
      failed: r.failed ? t('listsPage.wantingFailed', { count: fmt(r.failed) }) : '',
    }), r.failed ? 'warn' : 'ok');
    refresh();
  }

  async function downloadItem(it) {
    const r = await apiPost(`/api/collection/${it.series_id}/download`, { cvIssueIds: [it.cv_issue_id] });
    if (r.error) return notify(r.error, 'error');
    notify(t('listsPage.queuedIssue', { series: it.series_title || '', number: it.issue_number ?? '?' }), 'ok');
  }
  async function downloadMissing() {
    const bySeries = new Map();
    for (const it of missing) {
      if (!bySeries.has(it.series_id)) bySeries.set(it.series_id, []);
      bySeries.get(it.series_id).push(it.cv_issue_id);
    }
    // Count only what the server accepted; say what it refused.
    let issues = 0, series = 0, firstErr = '';
    for (const [sid, ids] of bySeries) {
      let r;
      try { r = await apiPost(`/api/collection/${sid}/download`, { cvIssueIds: ids }); } catch (e) { r = { error: errorText(e) }; }
      if (r?.error) { firstErr ||= r.error; continue; }
      issues += ids.length; series++;
    }
    if (issues) notify(t('listsPage.queuedMissingToast', { issues: t('common.nIssues', { count: fmt(issues) }), series: t('common.nSeries', { count: series }) }), 'ok');
    if (firstErr) notify(t('store.downloadFailed', { error: firstErr }), 'error');
  }

  // ---- story-arc import ----
  function toggleArc() {
    cblOpen = false; arcResults = arcResults === null ? [] : null; arcQ = ''; if (arcResults !== null && listId) setQuery({ list: null }); }
  async function searchArcs() {
    if (!arcQ.trim()) return;
    arcBusy = true;
    const r = await apiGet('/api/cv/arcs?q=' + encodeURIComponent(arcQ.trim())).catch((e) => ({ error: errorText(e) }));
    arcBusy = false;
    if (r?.error) return notify(r.error, 'error');
    arcResults = r.arcs || [];
  }
  async function importArc(a) {
    arcBusy = true;
    const r = await apiPost('/api/lists/import-arc', { arcId: a.id });
    arcBusy = false;
    if (r.error) return notify(r.error, 'error');
    notify(t('listsPage.importedArc', { name: a.name, issues: t('common.nIssues', { count: fmt(r.issues) }) }), 'ok');
    arcResults = null; arcQ = '';
    setQuery({ list: r.id });
    refresh();
  }
  function toggleCbl() {
    cblOpen = !cblOpen;
    if (!cblOpen) return;
    arcResults = null;
    if (listId) setQuery({ list: null });
    if (cblFiles === null) loadCatalog();
  }
  async function loadCatalog() {
    cblErr = '';
    const r = await apiGet('/api/lists/cbl-catalog').catch((e) => ({ error: errorText(e) }));
    if (r?.error) { cblErr = r.error; cblFiles = []; return; }
    cblFiles = r.files || [];
  }
  // Both import paths land here. A clean import opens the new list; one with
  // unmatched books stays on the panel so the skipped issues are visible.
  function cblDone(r) {
    cblBusy = false;
    if (r.error) return notify(r.error, 'error');
    cblResult = r;
    const skipped = r.total - r.imported;
    notify(t('listsPage.importedCbl', { name: r.name, imported: fmt(r.imported), total: fmt(r.total), skipped: skipped ? t('listsPage.skippedSuffix', { count: fmt(skipped) }) : '' }), skipped ? 'error' : 'ok');
    refresh();
    // Clean import: go straight to the list, and drop the result so the panel
    // comes back fresh (with the drop zone) next time it's opened.
    if (!skipped && !r.truncated) { cblResult = null; cblOpen = false; setQuery({ list: r.id }); }
  }
  function cblGo(dir) { cblDir = dir; cblQ = ''; cblPage = CBL_PAGE; }
  function showPreview(r, src) {
    cblPreviewBusy = false;
    if (r.error) return notify(r.error, 'error');
    cblPreview = { ...r, ...src }; cblPrevPage = 60; cblPrevFilter = 'all'; cblResult = null;
  }
  // A chosen or dropped file is previewed first — its books in order and what
  // you already own — and only imported from the preview's button.
  async function previewCblText(file) {
    if (!file || cblBusy || cblPreviewBusy) return;
    if (file.size > 4 * 1024 * 1024) return notify(t('listsPage.fileTooBig'), 'error');
    const xml = await file.text();
    cblPreviewBusy = true;
    showPreview(await apiPostText('/api/lists/cbl-preview', xml, 'application/xml'), { path: null, xml });
  }
  async function previewCatalog(path) {
    if (cblPreviewBusy) return;
    cblPreviewBusy = true;
    showPreview(await apiPost('/api/lists/cbl-preview', { path }), { path, xml: null });
  }
  async function importPreview() {
    const p = cblPreview;
    if (!p || cblBusy) return;
    cblBusy = true; cblResult = null;
    const r = p.path
      ? await apiPost('/api/lists/import-cbl-catalog', { path: p.path })
      : await apiPostText('/api/lists/import-cbl', p.xml, 'application/xml');
    cblPreview = null;
    cblDone(r);
  }
  async function importCblFile(e) {
    const input = e.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    await previewCblText(file);
  }
  // Drop handling is an enhancement on top of the <input type="file"> inside
  // the label, which keeps the keyboard/screen-reader path intact.
  async function cblDrop(e) {
    e.preventDefault(); cblDrag = false;
    await previewCblText(e.dataTransfer?.files?.[0]);
  }
  async function importCatalog(path) {
    cblBusy = true; cblResult = null;
    cblDone(await apiPost('/api/lists/import-cbl-catalog', { path }));
  }
</script>

<section class="scan-page lists-page">
  <div class="listx" class:has-detail={!!listId || arcOpen || cblShown}>
  <!-- RAIL: lists overview -->
  <aside class="listx__rail">
    <div class="listx__rail-head">
      <div class="listx__rail-top">
        <button class="listx__iconbtn" aria-label={t('common.back')} onclick={goBack}><Icon name="arrow-left" size={16} /></button>
        <div class="listx__rail-title">{t('listsPage.title')}</div>
        <span class="listx__rail-count">{loaded ? t('listsPage.nLists', { count: lists.length }) : ''}</span>
      </div>
      <div class="listx__rail-actions">
        <button class="listx__new" title={t('listsPage.newList')} aria-label={t('listsPage.newList')} onclick={createList}><Icon name="plus" size={14} /> {t('listsPage.new')}</button>
        <button class="listx__arcbtn" class:is-on={arcResults !== null} title={t('listsPage.importArcTitle')} aria-label={t('listsPage.importArc')} onclick={toggleArc}><Icon name="diamond" size={14} /> {t('listsPage.arc')}</button>
        <button class="listx__arcbtn" class:is-on={cblOpen} title={t('listsPage.importCblTitle')} aria-label={t('listsPage.importCbl')} onclick={toggleCbl}><Icon name="import" size={14} /> {t('listsPage.cbl')}</button>
      </div>
    </div>
    <div class="listx__rail-scroll">
      {#if loaded && !lists.length}
        <div class="listx__rail-empty">
          <div class="listx__rail-empty-art"><Icon name="list" size={22} /></div>
          <div>{t('listsPage.railEmpty')}</div>
        </div>
      {/if}
      {#if resumeArc && !listId}
        <button class="listx__resume" onclick={() => setQuery({ list: resumeArc.list.id })}>
          <span class="listx__resume-lbl">{t('listsPage.continue')}</span>
          <span class="listx__resume-body">
            <span class="listx__resume-name">{resumeArc.list.name}</span>
            <span class="listx__resume-next">#{resumeArc.pr.next.issue_number ?? '?'} · {resumeArc.pr.next.series || ''}</span>
          </span>
          <span class="listx__resume-go"><Icon name="play" size={15} /></span>
        </button>
      {/if}
      {#each lists as l (l.id)}
        {@const pct = l.items ? Math.round((l.owned / l.items) * 100) : 0}
        {@const status = arcStatus(progOf(l))}
        {@const pr = progOf(l)}
        <button class="listx__card" class:is-active={listId === l.id} onclick={() => { arcResults = null; cblOpen = false; setQuery({ list: l.id }); }}>
          <div class="listx__card-top">
            <span class="listx__card-name">{l.name}</span>
            {#if l.arc_cv_id}<span class="listx__card-arc" title={t('listsPage.fromArc')}><Icon name="diamond" size={13} /></span>{/if}
            {#if l.source}<span class="listx__card-arc" title={t('listsPage.fromCbl')}><Icon name="import" size={13} /></span>{/if}
            {#if l.public}<span class="listx__card-arc" title={l.mine ? t('listsPage.sharedWithEveryUser') : t('listsPage.sharedBy', { owner: l.owner || t('listsPage.anotherUser') })}><Icon name="users" size={13} /></span>{/if}
          </div>
          {#if status}
            <!-- One tick per issue: a 12-issue run is legible at a glance in a
                 way a percentage never is. -->
            <div class="listx__ticks" aria-hidden="true">
              {#each ticks(l) as lit}<span class="listx__tick" class:is-lit={lit}></span>{/each}
            </div>
            <div class="listx__card-prog">
              <span class="listx__card-sub">{t('listsPage.ownedOf', { owned: fmt(l.owned), total: fmt(l.items) })}</span>
              <span class="listx__status listx__status--{status}">
                {status === 'done' ? t('listsPage.done') : status === 'new' ? t('listsPage.statusNew') : t('listsPage.readOf', { read: fmt(pr.read), total: fmt(pr.total) })}
              </span>
            </div>
          {:else}
            <!-- No reader plugin: ownership is all we can honestly report. -->
            <div class="listx__card-prog">
              <span class="listx__card-track"><span class="listx__card-fill" class:is-done={pct >= 100} style="width:{pct}%"></span></span>
              <span class="listx__card-num">{fmt(l.owned)}/{fmt(l.items)}</span>
            </div>
          {/if}
        </button>
      {/each}
    </div>
  </aside>

  <!-- DETAIL -->
  <div class="listx__detail">
    {#if arcOpen}
      <div class="listx__scroll">
        <div class="listx__arc">
          <div class="listx__arc-head"><span class="listx__arc-ico"><Icon name="diamond" size={16} /></span><div class="listx__arc-title">{t('listsPage.importArcTitle')}</div></div>
          <p class="listx__arc-sub">{t('listsPage.arcSub')}</p>
          <form class="listx__arc-form" onsubmit={(e) => { e.preventDefault(); searchArcs(); }}>
            <div class="listx__arc-field">
              <Icon name="search" size={15} />
              <input placeholder={t('listsPage.arcPlaceholder')} bind:value={arcQ} spellcheck="false" />
            </div>
            <button class="listx__arc-go" disabled={arcBusy}>{arcBusy ? t('common.working') : t('common.search')}</button>
          </form>
          {#each arcResults as a (a.id)}
            <div class="listx__arc-hit">
              <div class="listx__arc-cover"><Cover coverUrl={a.image_url} title={a.name || '?'} /></div>
              <div class="listx__arc-info">
                <div class="listx__arc-name">{a.name}</div>
                <div class="listx__arc-meta">{[a.publisher, a.issues ? t('common.nIssues', { count: fmt(a.issues) }) : null].filter(Boolean).join(' · ')}</div>
                {#if a.deck}<div class="listx__arc-deck">{a.deck}</div>{/if}
              </div>
              <button class="listx__arc-import" disabled={arcBusy} onclick={() => importArc(a)}>{t('listsPage.import')}</button>
            </div>
          {/each}
          {#if arcResults.length === 0 && arcQ.trim()}<div class="listx__arc-empty">{t('listsPage.noArcs', { query: arcQ })}</div>{/if}
        </div>
      </div>
    {:else if cblShown}
      {#if cblPreview}
        {@const noId = cblPrevNoId}
        {@const missing = cblPrevMissing}
        {@const pct = (n) => (cblPreview.total ? (n / cblPreview.total) * 100 : 0).toFixed(2)}
        <div class="listx__scroll listx__prevpane">
          <div class="listx__prev-head">
            <div class="listx__prev-inner">
              <div class="listx__prev-top">
                <button class="listx__prev-back" onclick={() => (cblPreview = null)}><Icon name="arrow-left" size={15} /> {t('common.back')}</button>
                <div class="listx__prev-titles">
                  <div class="listx__prev-tags"><span class="listx__prev-pill">{t('listsPage.preview')}</span><span class="listx__prev-prov">{cblPreview.path ? cblPreview.path.split('/').slice(0, -1).join(' / ') : t('listsPage.fromYourFile')}</span></div>
                  <div class="listx__prev-name">{cblPreview.name}</div>
                  <div class="listx__prev-sub">{t('listsPage.previewSub')}</div>
                </div>
              </div>
              <div class="listx__prev-stats">
                <div class="listx__prev-stat" style="--tone:var(--muted)"><div class="listx__prev-stat-l"><span class="listx__prev-dot"></span>{t('common.issues')}</div><div class="listx__prev-stat-v">{fmt(cblPreview.total)}</div></div>
                <div class="listx__prev-stat" style="--tone:var(--green)"><div class="listx__prev-stat-l"><span class="listx__prev-dot"></span>{t('listsPage.alreadyOwned')}</div><div class="listx__prev-stat-v">{fmt(cblPreview.owned)}</div></div>
                <div class="listx__prev-stat" style="--tone:var(--amber)"><div class="listx__prev-stat-l"><span class="listx__prev-dot"></span>{t('listsPage.missing')}</div><div class="listx__prev-stat-v">{fmt(missing)}</div></div>
                <div class="listx__prev-stat" style="--tone:{noId ? '#ff8f3d' : 'var(--green)'}"><div class="listx__prev-stat-l"><span class="listx__prev-dot"></span>{t('listsPage.noId')}</div><div class="listx__prev-stat-v">{fmt(noId)}</div></div>
              </div>
              <div class="listx__prev-segbar">
                {#if cblPreview.owned}<div class="is-owned" style="width:{pct(cblPreview.owned)}%" title={t('listsPage.segOwnedTitle', { count: cblPreview.owned })}></div>{/if}
                {#if missing}<div class="is-missing" style="width:{pct(missing)}%" title={t('listsPage.segMissingTitle', { count: missing })}></div>{/if}
                {#if noId}<div class="is-byname" style="width:{pct(noId)}%" title={t('listsPage.segNoIdTitle', { count: noId })}></div>{/if}
              </div>
              <div class="listx__prev-legend">
                {#if cblPreview.owned}<span style="--tone:var(--green)"><i></i>{t('listsPage.owned')} <b>{fmt(cblPreview.owned)}</b></span>{/if}
                {#if missing}<span style="--tone:var(--amber)"><i></i>{t('listsPage.missing')} <b>{fmt(missing)}</b></span>{/if}
                {#if noId}<span style="--tone:#ff8f3d"><i></i>{t('listsPage.matchedByName')} <b>{fmt(noId)}</b></span>{/if}
              </div>
              {#if noId > 0}
                <div class="listx__prev-note"><Icon name="alert-triangle" size={15} /><span>{t('listsPage.noIdNote', { count: noId })}</span></div>
              {/if}
              <div class="listx__prev-filters">
                {#each [['all', 'common.all', cblPreview.total], ['missing', 'listsPage.missing', missing], ['noid', 'listsPage.filterNoId', noId], ['owned', 'listsPage.owned', cblPreview.owned]] as [id, label, count] (id)}
                  <button class="listx__prev-filter" class:is-on={cblPrevFilter === id} onclick={() => { cblPrevFilter = id; cblPrevPage = 60; }}>{t(label)}<span>{fmt(count)}</span></button>
                {/each}
                <button class="listx__prev-group" class:is-on={cblPrevGroup} onclick={() => (cblPrevGroup = !cblPrevGroup)}><Icon name="layers" size={13} /> {t('listsPage.groupBySeries')}</button>
              </div>
            </div>
          </div>
          <div class="listx__prev-body">
            {#if !cblPrevFiltered.length}
              <div class="listx__arc-empty">{t(cblPrevFilter === 'noid' ? 'listsPage.everyHasId' : cblPrevFilter === 'missing' ? 'listsPage.ownEveryMatched' : 'listsPage.nothingToShow')}</div>
            {/if}
            {#each cblPrevRuns as r, ri (ri)}
              {#if cblPrevGroup}
                <div class="listx__prev-run">
                  <span class="listx__prev-run-series">{r.series}</span>
                  {#if r.volume}<span class="listx__prev-run-vol">({r.volume})</span>{/if}
                  <span class="listx__prev-run-own" class:is-all={r.owned === r.books.length} class:is-some={r.owned > 0 && r.owned < r.books.length}>{t('listsPage.ownedOf', { owned: r.owned, total: r.books.length })}</span>
                  <span class="listx__prev-run-line"></span>
                  <span class="listx__prev-run-range">{r.range}</span>
                </div>
              {/if}
              {#each r.books as b (b.n)}
                {@const st = cblState(b)}
                <div class="listx__prev-row" data-st={st}>
                  <span class="listx__prev-n">{b.n}</span>
                  <span class="listx__prev-rdot"></span>
                  <span class="listx__prev-rname">{#if !cblPrevGroup}<span class="listx__prev-rseries">{b.series} </span>{/if}<b>#{b.number}</b>{#if b.volume}<span class="listx__prev-rvol"> ({b.volume})</span>{/if}</span>
                  <span class="listx__prev-badge">{t(st === 'owned' ? 'listsPage.owned' : st === 'missing' ? 'listsPage.missing' : 'listsPage.byName')}</span>
                </div>
              {/each}
            {/each}
            {#if cblPrevFiltered.length > cblPrevPage}
              <button class="listx__cbl-more" onclick={() => (cblPrevPage += 120)}>{t('listsPage.showMore', { count: fmt(cblPrevFiltered.length - cblPrevPage) })}</button>
            {/if}
            {#if cblPreview.truncated}<div class="listx__prev-trunc">{t('listsPage.previewTruncated', { total: fmt(cblPreview.total) })}</div>{/if}
          </div>
          <div class="listx__prev-foot">
            <div class="listx__prev-inner listx__prev-foot-row">
              <span class="listx__prev-outcome">{t('listsPage.outcome', { matched: t('listsPage.outcomeById', { count: cblPreview.withIds }) + (noId ? ', ' + t('listsPage.outcomeByName', { count: fmt(noId) }) : ''), owned: fmt(cblPreview.owned) })}</span>
              <button class="listx__prev-cancel" onclick={() => (cblPreview = null)}>{t('common.cancel')}</button>
              <button class="listx__prev-import" disabled={cblBusy} onclick={importPreview}><Icon name="import" size={15} /> {cblBusy ? t('listsPage.importing') : t('listsPage.importThisList')}</button>
            </div>
          </div>
        </div>
      {:else}
      <div class="listx__scroll">
        <div class="listx__cbl">
          <div class="listx__cbl-head">
            <span class="listx__cbl-ico"><Icon name="import" size={19} /></span>
            <div>
              <div class="listx__arc-title">{t('listsPage.importCblTitle')}</div>
              <p class="listx__cbl-sub">{t('listsPage.cblSub')}</p>
            </div>
          </div>

          {#if cblResult}
            {@const skipped = cblResult.total - cblResult.imported}
            <div class="listx__cbl-result" class:is-clean={!skipped}>
              <div class="listx__cbl-result-row">
                <span class="listx__cbl-result-ico"><Icon name={skipped ? 'alert-triangle' : 'check'} size={17} /></span>
                <div class="listx__cbl-result-text">
                  <div class="listx__cbl-result-title">{t('listsPage.importedName', { name: cblResult.name })}</div>
                  <div class="listx__cbl-result-sub">{t('listsPage.importedOf', { imported: fmt(cblResult.imported), total: fmt(cblResult.total) })}</div>
                </div>
                <button class="listx__cbl-ghost" onclick={() => (cblResult = null)}>{t('listsPage.dismiss')}</button>
                <button class="listx__cbl-primary" onclick={() => { cblOpen = false; setQuery({ list: cblResult.id }); }}>{t('listsPage.openList')}</button>
              </div>
              <div class="listx__cbl-tiles">
                <div class="listx__cbl-tile is-ok"><div class="listx__cbl-tile-n">{fmt(cblResult.imported)}</div><div class="listx__cbl-tile-l">{t('listsPage.matched')}</div></div>
                <div class="listx__cbl-tile" class:is-warn={skipped > 0}><div class="listx__cbl-tile-n">{fmt(skipped)}</div><div class="listx__cbl-tile-l">{t('listsPage.couldntMatch')}</div></div>
              </div>
              {#if cblResult.unmatched?.length}
                <div class="listx__cbl-unmatched">
                  <div class="listx__cbl-unmatched-head"><Icon name="alert-triangle" size={15} /><span>{t('listsPage.unmatchedHead')}</span></div>
                  {#each cblResult.unmatched as u}
                    <div class="listx__cbl-unmatched-row"><span class="listx__cbl-unmatched-label">{u.series} #{u.number}{u.volume ? ` (${u.volume})` : ''}</span><span class="listx__cbl-unmatched-why">{u.reason || t('listsPage.noMatch')}</span></div>
                  {/each}
                </div>
              {/if}
              {#if cblResult.truncated}<div class="listx__cbl-trunc">{t('listsPage.importTruncated')}</div>{/if}
            </div>
          {:else}
            <label class="listx__cbl-drop" class:is-busy={cblBusy || cblPreviewBusy} class:is-drag={cblDrag}
              ondragover={(e) => { e.preventDefault(); if (!cblBusy) cblDrag = true; }}
              ondragleave={() => (cblDrag = false)} ondrop={cblDrop}>
              <span class="listx__cbl-drop-ico"><Icon name="upload" size={20} /></span>
              <span class="listx__cbl-drop-text">
                <span class="listx__cbl-drop-title">{t(cblBusy ? 'listsPage.dropImporting' : cblPreviewBusy ? 'listsPage.dropReading' : 'listsPage.dropChoose')}</span>
                <span class="listx__cbl-drop-sub">{t(cblBusy ? 'listsPage.dropMatching' : 'listsPage.dropHint')}</span>
              </span>
              {#if cblBusy || cblPreviewBusy}<span class="listx__cbl-drop-busy">{t(cblBusy ? 'listsPage.importing' : 'listsPage.reading')}</span>{/if}
              <input type="file" accept=".cbl,.xml,text/xml,application/xml" disabled={cblBusy || cblPreviewBusy} onchange={importCblFile} />
            </label>
          {/if}

          <div class="listx__cbl-cathead">
            <span class="listx__cbl-cattitle">{t('listsPage.communityLists')}</span>
            {#if cblFiles?.length}<span class="listx__cbl-catcount">{t('listsPage.nLists', { count: fmt(cblFiles.length) })}</span>{/if}
            <a class="listx__cbl-catsrc" href="https://github.com/DieselTech/CBL-ReadingLists" target="_blank" rel="noreferrer">{'DieselTech/CBL-ReadingLists'} <Icon name="external-link" size={11} /></a>
          </div>
          <div class="listx__arc-field listx__cbl-filter">
            <Icon name="search" size={15} />
            <input placeholder={t('listsPage.filterPlaceholder')} bind:value={cblQ} oninput={() => (cblPage = CBL_PAGE)} spellcheck="false" />
          </div>
          <div class="listx__cbl-crumbs">
            <button class="listx__cbl-crumb" class:is-cur={!cblDir.length && !cblSearching} onclick={() => cblGo([])}>{t('listsPage.allPublishers')}</button>
            {#each cblDir as seg, i}
              <span class="listx__cbl-sep"><Icon name="chevron-right" size={14} /></span>
              <button class="listx__cbl-crumb" class:is-cur={i === cblDir.length - 1 && !cblSearching} onclick={() => cblGo(cblDir.slice(0, i + 1))}>{seg}</button>
            {/each}
            {#if cblSearching}<span class="listx__cbl-searching">{t('listsPage.searchingAll')}</span>{/if}
          </div>

          {#if cblFiles === null}
            <div class="listx__arc-empty">{t('listsPage.loadingCatalog')}</div>
          {:else if cblErr}
            <div class="listx__cbl-error"><Icon name="alert-triangle" size={15} /><span>{cblErr}</span><button class="listx__cbl-ghost" onclick={loadCatalog}>{t('listsPage.tryAgain')}</button></div>
          {:else}
            {#if cblFolders.length}
              <div class="listx__cbl-folders">
                {#each cblFolders as f (f.name)}
                  <button class="listx__cbl-folder" onclick={() => cblGo([...cblDir, f.name])}>
                    <span class="listx__cbl-folder-ico" style="--tone:{f.tone}"><Icon name="folder" size={16} /></span>
                    <span class="listx__cbl-folder-text"><span class="listx__cbl-folder-name">{f.name}</span><span class="listx__cbl-folder-meta">{t('listsPage.nLists', { count: f.lists })}{f.subs ? ' · ' + t('listsPage.nFolders', { count: f.subs }) : ''}</span></span>
                    <Icon name="chevron-right" size={14} />
                  </button>
                {/each}
              </div>
            {/if}
            {#if !cblFolders.length && !cblHits.length}
              <div class="listx__arc-empty">{cblSearching ? t('listsPage.noListsMatch', { query: cblQ }) : t('listsPage.folderEmpty')}</div>
            {/if}
            <div class="listx__cbl-cards">
              {#each cblVisible as c (c.path)}
                {@const done = cblImported.has(c.path)}
                <div class="listx__cbl-card">
                  <span class="listx__cbl-pub" style="--tone:{cblTone(c.publisher)}">{c.publisher.slice(0, 2).toUpperCase()}</span>
                  <div class="listx__cbl-card-text">
                    <div class="listx__cbl-card-title">{c.title}</div>
                    <div class="listx__cbl-card-meta"><span>{c.publisher}</span>{#if c.date}<span class="listx__cbl-dot">·</span><span>{c.date}</span>{/if}{#if c.dir.length > 1}<span class="listx__cbl-dot">·</span><span class="listx__cbl-crumbtxt">{c.dir.slice(1).join(' / ')}</span>{/if}</div>
                  </div>
                  {#if done}<span class="listx__cbl-done">{t('listsPage.imported')}</span>{/if}
                  <button class="listx__cbl-ghost" disabled={cblPreviewBusy || cblBusy} onclick={() => previewCatalog(c.path)}>{t('listsPage.preview')}</button>
                  <button class="listx__cbl-import" class:is-again={done} disabled={cblBusy} onclick={() => importCatalog(c.path)}>{t(done ? 'listsPage.reimport' : 'listsPage.import')}</button>
                </div>
              {/each}
            </div>
            {#if cblHits.length > cblVisible.length}
              <button class="listx__cbl-more" onclick={() => (cblPage += CBL_PAGE)}>{t('listsPage.showMore', { count: fmt(cblHits.length - cblVisible.length) })}</button>
            {/if}
          {/if}
        </div>
      </div>
      {/if}
    {:else if detError && !det}
      <LoadError error={detError} onretry={refresh} />
    {:else if det}
      {#if detError}<LoadError compact error={detError} onretry={refresh} />{/if}
      <div class="listx__dhead">
        <button class="listx__iconbtn listx__back" aria-label={t('listsPage.lists')} onclick={() => setQuery({ list: null })}><Icon name="arrow-left" size={16} /></button>
        <div class="listx__dtitle-wrap">
          <div class="listx__dtitle-row">
            <span class="listx__dtitle">{det.name}</span>
            {#if isTrusted() && det.mine !== false}<button class="listx__edit" title={t('listsPage.renameList')} onclick={() => renameList(det)}><Icon name="edit" size={15} /></button>{/if}
          </div>
          <div class="listx__dsummary">{[
            t('common.nIssues', { count: fmt(rows.length) }),
            t('common.nSeries', { count: fmt(seriesCount) }),
            det.arc_cv_id ? t('listsPage.fromArcSuffix') : det.source ? t('listsPage.fromCblSuffix') : null,
            det.mine === false ? t('listsPage.sharedBySuffix', { owner: det.owner || t('listsPage.anotherUser') }) : null,
            det.public && det.mine !== false ? t('listsPage.sharedWithEveryoneSuffix') : null,
          ].filter(Boolean).join(' · ')}</div>
        </div>
        <div class="listx__dactions">
          {#if hasReader && rows.length}
            <button class="listx__continue" disabled={!arc.nextReadable}
              title={t(arc.done ? 'listsPage.everyRead' : arc.nextReadable ? 'listsPage.openNext' : 'listsPage.nextNotOnShelf')}
              onclick={continueArc}>
              <Icon name={arc.done ? 'check' : 'play'} size={15} />
              {arc.done ? t('listsPage.arcComplete') : arc.nextReadable ? t('listsPage.continueIssue', { number: arc.nextReadable.issue_number ?? '?' }) : t('listsPage.blockedByGap')}
            </button>
          {/if}
          {#if wantable.length && can('library.manage')}
            <button class="listx__want" disabled={wanting} title={t('listsPage.wantAllTitle')} onclick={wantList}><Icon name="target" size={15} /> {wanting ? t('listsPage.wanting') : t('listsPage.wantAll', { count: fmt(wantable.length) })}</button>
          {/if}
          {#if missing.length && can('downloads.grab')}
            <button class="listx__dl" onclick={downloadMissing}><Icon name="download" size={15} /> {t('listsPage.downloadMissing', { count: fmt(missing.length) })}</button>
          {/if}
          {#if det.mine !== false && (det.public || can('lists.share'))}
            <button class="listx__share" onclick={() => toggleShared(det)}
              title={t(det.public ? 'listsPage.stopSharing' : 'listsPage.letEveryoneSee')}>
              <Icon name="users" size={15} /> {t(det.public ? 'listsPage.shared' : 'listsPage.share')}
            </button>
          {/if}
          {#if det.mine !== false}<button class="listx__del" onclick={() => deleteList(det)}>{t('common.delete')}</button>{/if}
        </div>
      </div>
      <div class="listx__dbar">
        <span class="listx__dbar-track"><span class="listx__dbar-fill" class:is-done={detPct >= 100} style="width:{detPct}%"></span></span>
        {#if hasReader}
          <span class="listx__dbar-num">{t('listsPage.readOfTotal', { read: fmt(arc.readCount), total: fmt(rows.length) })}{arc.inProgressCount ? t('listsPage.inProgress', { count: fmt(arc.inProgressCount) }) : ''}</span>
        {:else}
          <!-- No reader plugin: we genuinely do not know what has been read,
               so show what we DO know rather than dressing ownership up. -->
          <span class="listx__dbar-num">{t('listsPage.ownedOfTotal', { owned: fmt(ownedCount), total: fmt(rows.length) })}</span>
        {/if}
        {#if missing.length}<span class="listx__dbar-gaps">{t('listsPage.nMissing', { count: fmt(missing.length) })}</span>{/if}
      </div>
      <div class="listx__scroll" bind:this={scroller} onscroll={onListScroll}>
        <div class="listx__items" bind:this={itemsEl}>
          {#if !rows.length}
            <div class="listx__d-empty">
              <div class="listx__d-empty-art"><Icon name="list" size={22} /></div>
              <div>{t('listsPage.emptyList')}</div>
            </div>
          {/if}
          {#if range.padTop > 0}<div style="height:{range.padTop}px"></div>{/if}
          {#each rows.slice(range.start, range.end) as it, vi (it.cv_issue_id)}
            {@const idx = range.start + vi}
            {@const st = it.owned ? 'owned' : it.series_id ? 'missing' : 'notlib'}
            {@const kind = arc.nodeKind(it, idx)}
            <div class="listx__item listx__item--{kind}"
              class:is-current={kind === 'current'}
              class:is-first={idx === 0} class:is-last={idx === rows.length - 1}>
              <!-- The rail: filled up to where the run has got to, grey after.
                   It stops AT a gap on purpose — see positionIndex. -->
              <span class="listx__spine" class:is-done={arc.spineDone(idx)}></span>
              <span class="listx__node listx__node--{kind}" title={t(kind === 'current' ? 'listsPage.nodeCurrent' : kind === 'read' ? 'listsPage.nodeRead' : kind === 'missing' ? 'listsPage.nodeMissing' : 'listsPage.nodeUnread')}>
                {#if kind === 'read'}<Icon name="check" size={12} />{/if}
              </span>
              <div class="listx__cover" class:is-read={kind === 'read'} class:is-gap={kind === 'missing'}>
                {#if kind === 'missing'}
                  <div class="listx__gapcover" aria-label={t('listsPage.notOwned')}>#{it.issue_number ?? '?'}</div>
                {:else}
                  <Cover coverUrl={coverOf(it)} title={it.series_title || '?'} />
                {/if}
              </div>
              <div class="listx__imain">
                {#if it.series_id}
                  <a class="listx__iseries" href={'/volume/' + it.series_id} onclick={(e) => { e.preventDefault(); navigate('/volume/' + it.series_id); }}>{it.series_title || t('listsPage.unknownSeries')} <span class="listx__inum">#{it.issue_number ?? '?'}</span></a>
                {:else}<span class="listx__iseries">{it.series_title || t('listsPage.unknownSeries')} <span class="listx__inum">#{it.issue_number ?? '?'}</span></span>{/if}
                {#if kind === 'missing'}
                  <div class="listx__isub listx__isub--gap">{t('listsPage.notOwnedPosition', { position: idx + 1 })}</div>
                {:else}
                  <div class="listx__isub">{[it.title, it.cover_date].filter(Boolean).join(' · ')}</div>
                {/if}
                {#if kind === 'current'}<div class="listx__nexttag">{t('listsPage.readNext')}</div>{/if}
              </div>
              {#if !hasReader || kind === 'missing'}
                <span class="listx__badge listx__badge--{st}">{t(st === 'owned' ? 'listsPage.badgeOwned' : st === 'missing' ? 'listsPage.badgeMissing' : 'listsPage.badgeNotInLibrary')}</span>
              {/if}
              <div class="listx__iact">
                {#if kind === 'current'}
                  <button class="listx__readnow" onclick={() => openInReader(it)}><Icon name="play" size={13} /> {t('listsPage.read')}</button>
                {/if}
                {#each issueActions as a (a.id + ':' + issueActionsTick.n)}
                  {#if !a.when || a.when(it)}
                    <button class="listx__ibtn" title={typeof a.title === 'function' ? a.title(it) : a.title} onclick={() => a.run(it, null)}>{@html typeof a.icon === 'function' ? a.icon(it) : a.icon}</button>
                  {/if}
                {/each}
                {#if !it.owned && it.series_id && can('downloads.grab')}
                  <button class="listx__ibtn" title={t('listsPage.downloadThis')} onclick={() => downloadItem(it)}><Icon name="download" size={14} /></button>
                {:else if !it.series_id && it.cv_series_id && isTrusted()}
                  <button class="listx__addbtn" disabled={addingSeries === it.cv_series_id} title={t('listsPage.addSeriesTitle')} onclick={() => addSeries(it)}>{addingSeries === it.cv_series_id ? t('listsPage.adding') : t('listsPage.addSeries')}</button>
                {/if}
                <button class="listx__ibtn" title={t('listsPage.moveUp')} disabled={idx === 0} onclick={() => move(idx, -1)}><Icon name="arrow-up" size={14} /></button>
                <button class="listx__ibtn" title={t('listsPage.moveDown')} disabled={idx === rows.length - 1} onclick={() => move(idx, 1)}><Icon name="arrow-down" size={14} /></button>
                <button class="listx__ibtn" title={t('listsPage.removeFromList')} onclick={() => removeItem(it)}><Icon name="close" size={14} /></button>
              </div>
            </div>
          {/each}
          {#if range.padBottom > 0}<div style="height:{range.padBottom}px"></div>{/if}
        </div>
      </div>
    {:else}
      <div class="listx__placeholder">
        <div class="listx__ph-art"><Icon name="list" size={26} /></div>
        <div class="listx__ph-title">{t('listsPage.pickList')}</div>
        <p class="listx__ph-body">{t('listsPage.pickListBody')}</p>
      </div>
    {/if}
  </div>
  </div>
</section>

<style>
  .listx { display: grid; grid-template-columns: 300px 1fr; flex: 1; min-height: 0; }
  .listx__rail { border-right: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
  .listx__rail-head { flex: none; padding: 16px 16px 12px; }
  .listx__rail-top { display: flex; align-items: center; gap: 11px; }
  .listx__iconbtn { width: 34px; height: 34px; display: grid; place-items: center; border: 1px solid var(--line); background: transparent; color: var(--muted); border-radius: 8px; cursor: pointer; flex: none; }
  .listx__iconbtn:hover { color: var(--text); }
  .listx__rail-title { font-family: var(--font-display); font-size: 21px; letter-spacing: .03em; }
  .listx__rail-count { margin-left: auto; font: 11px var(--font-mono); color: var(--faint); }
  /* Three compact actions (New · Arc · CBL) — short labels so they sit on one
     row in the 300px rail; the open panel's button takes the accent tint. */
  .listx__rail-actions { display: flex; gap: 6px; margin-top: 11px; flex-wrap: wrap; }
  .listx__new, .listx__arcbtn { height: 32px; padding: 0 11px; border: 1px solid var(--line); background: transparent; border-radius: 7px; font: 600 12px var(--font-body); cursor: pointer; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
  .listx__new { color: var(--text); }
  .listx__arcbtn { color: var(--muted); }
  .listx__new:hover, .listx__arcbtn:hover { color: var(--text); border-color: #4a4266; }
  .listx__arcbtn.is-on { border-color: var(--accent); background: rgba(255,45,111,.1); color: var(--accent); }
  .listx__rail-scroll { flex: 1; overflow-y: auto; padding: 4px 12px 30px; }
  .listx__rail-empty { padding: 40px 16px; text-align: center; color: var(--faint); font-size: 13px; line-height: 1.55; }
  .listx__rail-empty-art { width: 46px; height: 46px; margin: 0 auto 12px; border-radius: 12px; background: var(--panel-2); display: grid; place-items: center; color: #6f6885; }
  .listx__card { display: block; width: 100%; text-align: left; border: 1px solid var(--line); background: rgba(255,255,255,.012); border-radius: 11px; padding: 12px 13px; margin-bottom: 9px; cursor: pointer; }
  .listx__card:hover { border-color: #4a4266; }
  .listx__card.is-active { border-color: var(--accent); background: rgba(255,45,111,.08); }
  .listx__card-top { display: flex; align-items: center; gap: 9px; }
  .listx__card-name { flex: 1; min-width: 0; font-size: 14px; font-weight: 600; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__card-arc { color: #a78bfa; display: flex; flex: none; }
  .listx__card-prog { display: flex; align-items: center; gap: 9px; margin-top: 9px; }
  .listx__card-track { display: block; flex: 1; height: 5px; border-radius: 3px; background: var(--panel-2); overflow: hidden; }
  .listx__card-fill { display: block; height: 100%; background: var(--accent); }
  .listx__card-fill.is-done { background: var(--green); }
  .listx__card-num { font: 10.5px var(--font-mono); color: var(--faint); white-space: nowrap; }

  .listx__detail { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
  .listx__scroll { flex: 1; overflow-y: auto; }
  .listx__dhead { flex: none; display: flex; align-items: center; gap: 12px; padding: 16px 24px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .listx__back { display: none; }
  .listx__dtitle-wrap { min-width: 0; }
  .listx__dtitle-row { display: flex; align-items: center; gap: 9px; }
  .listx__dtitle { font-family: var(--font-display); font-size: 21px; letter-spacing: .03em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__edit { width: 28px; height: 28px; display: grid; place-items: center; background: none; border: none; color: #6f6885; cursor: pointer; }
  .listx__edit:hover { color: var(--text); }
  .listx__dsummary { font: 11.5px var(--font-mono); color: var(--faint); margin-top: 3px; }
  .listx__dactions { margin-left: auto; display: flex; gap: 9px; }
  .listx__dl { height: 36px; padding: 0 15px; border: none; background: var(--accent); color: #fff; border-radius: 8px; font: 600 12.5px var(--font-body); cursor: pointer; display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }
  .listx__want { height: 36px; padding: 0 14px; border-radius: 8px; border: 1px solid rgba(255,45,111,.45); background: rgba(255,45,111,.08); color: var(--accent); font: 600 12.5px var(--font-body); cursor: pointer; display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }
  .listx__want:disabled { opacity: .6; cursor: default; }
  .listx__share { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 13px; border: 1px solid var(--line); background: transparent; color: var(--faint); border-radius: 8px; font: 600 12.5px var(--font-body); cursor: pointer; }
  .listx__share:hover { color: var(--text); border-color: var(--accent); }
  .listx__del { height: 36px; padding: 0 13px; border: 1px solid rgba(255,90,82,.35); background: transparent; color: var(--red); border-radius: 8px; font: 600 12.5px var(--font-body); cursor: pointer; }
  .listx__dbar { flex: none; padding: 14px 24px; border-bottom: 1px solid #221e2c; display: flex; align-items: center; gap: 14px; }
  .listx__dbar-track { display: block; flex: 1; height: 6px; border-radius: 3px; background: var(--panel-2); overflow: hidden; }
  .listx__dbar-fill { display: block; height: 100%; background: var(--accent); }
  .listx__dbar-fill.is-done { background: var(--green); }
  .listx__dbar-num { font: 12px var(--font-mono); color: var(--muted); }

  .listx__items { max-width: 820px; margin: 0 auto; padding: 10px 16px 60px; }
  /* ---- the spine -------------------------------------------------------
     A list is a run you read through, so the rows sit on one continuous rail
     with a node each. The rail is filled up to where you have got to and grey
     after, and it stops AT a gap rather than through it. */
  .listx__item { position: relative; display: flex; align-items: center; gap: 13px; padding: 9px 12px 9px 0; border-radius: 10px; }
  .listx__item:hover { background: rgba(255,255,255,.025); }
  .listx__item:hover .listx__iact { opacity: 1; }

  .listx__spine { position: absolute; left: 21px; top: 0; bottom: 0; width: 2px; background: var(--line); }
  .listx__spine.is-done { background: var(--green); }
  /* the run has a beginning and an end — do not draw past them */
  .listx__item.is-first .listx__spine { top: 50%; }
  .listx__item.is-last .listx__spine { bottom: 50%; }
  .listx__item.is-first.is-last .listx__spine { display: none; }

  .listx__node {
    position: relative; z-index: 1; flex: none; margin-left: 10px;
    width: 22px; height: 22px; border-radius: 50%;
    display: grid; place-items: center;
    background: var(--panel); border: 2px solid var(--line); color: #0b0a0f;
  }
  .listx__node--read { background: var(--green); border-color: var(--green); color: #0b0a0f; }
  .listx__node--current { background: var(--amber, #f2b705); border-color: var(--amber, #f2b705); box-shadow: 0 0 0 5px rgba(242,183,5,.18); }
  .listx__node--missing { background: transparent; border-color: var(--red); border-style: dashed; }

  /* The current issue is physically a different object, so you never have to
     scan for where you are. */
  .listx__item--current {
    background: rgba(242,183,5,.06);
    border: 1px solid rgba(242,183,5,.35);
    padding-top: 13px; padding-bottom: 13px;
  }
  .listx__item--current .listx__cover :global(.cover) { width: 46px; height: 64px; }
  .listx__nexttag {
    margin-top: 3px; font: 700 10px var(--font-display); letter-spacing: .1em;
    text-transform: uppercase; color: var(--amber, #f2b705);
  }
  .listx__readnow {
    display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 11px;
    border: 1px solid rgba(242,183,5,.5); background: rgba(242,183,5,.12);
    color: var(--amber, #f2b705); border-radius: 7px; font: 600 12px var(--font-body); cursor: pointer;
  }
  .listx__readnow:hover { background: rgba(242,183,5,.2); }

  /* A read issue is done with: dim it so the unread ones carry the eye. */
  .listx__cover.is-read :global(.cover) { opacity: .55; }
  /* A gap is drawn as an absence, not as a broken cover. */
  .listx__gapcover {
    width: 32px; height: 44px; border-radius: 5px;
    border: 1.5px dashed rgba(255,90,82,.55); color: rgba(255,90,82,.8);
    display: grid; place-items: center; font: 600 10px var(--font-mono);
  }
  .listx__isub--gap { color: rgba(255,90,82,.8); }
  .listx__dbar-gaps { font: 12px var(--font-mono); color: var(--red); }

  .listx__continue {
    display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 14px;
    border: 1px solid rgba(242,183,5,.45); background: rgba(242,183,5,.12);
    color: var(--amber, #f2b705); border-radius: 8px; font: 600 12.5px var(--font-body); cursor: pointer;
  }
  .listx__continue:hover:not(:disabled) { background: rgba(242,183,5,.2); }
  .listx__continue:disabled { opacity: .5; cursor: default; }

  /* ---- the arc index ---------------------------------------------------- */
  .listx__ticks { display: flex; gap: 2px; margin: 8px 0 6px; }
  .listx__tick { flex: 1; height: 4px; border-radius: 2px; background: var(--panel-2); min-width: 2px; }
  .listx__tick.is-lit { background: var(--green); }
  .listx__card-sub { font: 11.5px var(--font-mono); color: var(--muted); }
  .listx__status {
    margin-left: auto; padding: 1px 8px; border-radius: 999px;
    font: 700 10px var(--font-display); letter-spacing: .08em; text-transform: uppercase;
  }
  .listx__status--done { background: rgba(95,211,138,.14); color: var(--green); }
  .listx__status--reading { background: rgba(242,183,5,.14); color: var(--amber, #f2b705); }
  .listx__status--new { background: var(--panel-2); color: var(--muted); }

  .listx__resume {
    display: flex; align-items: center; gap: 11px; width: 100%; text-align: left;
    margin-bottom: 10px; padding: 11px 13px; cursor: pointer;
    background: rgba(242,183,5,.08); border: 1px solid rgba(242,183,5,.32); border-radius: 12px;
  }
  .listx__resume:hover { background: rgba(242,183,5,.14); }
  .listx__resume-lbl {
    font: 700 9.5px var(--font-display); letter-spacing: .12em; text-transform: uppercase;
    color: var(--amber, #f2b705); writing-mode: vertical-rl; transform: rotate(180deg);
  }
  .listx__resume-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
  .listx__resume-name { font: 600 13px var(--font-body); color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__resume-next { font: 11.5px var(--font-mono); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__resume-go { flex: none; color: var(--amber, #f2b705); }

  .listx__pos { width: 22px; text-align: center; font: 12px var(--font-mono); color: #6f6885; flex: none; }
  .listx__cover :global(.cover) { width: 32px; height: 44px; border-radius: 5px; }
  .listx__imain { flex: 1; min-width: 0; }
  .listx__iseries { display: block; font-size: 13.5px; font-weight: 600; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  a.listx__iseries:hover { color: var(--accent); }
  .listx__inum { color: var(--faint); font-weight: 500; }
  .listx__isub { font-size: 11.5px; color: var(--faint); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__badge { font: 600 10px var(--font-body); text-transform: uppercase; letter-spacing: .04em; border: 1px solid; border-radius: 5px; padding: 3px 8px; flex: none; }
  .listx__badge--owned { color: var(--green); border-color: rgba(95,211,138,.4); background: rgba(95,211,138,.1); }
  .listx__badge--missing { color: var(--amber); border-color: rgba(255,194,75,.4); background: rgba(255,194,75,.1); }
  .listx__badge--notlib { color: var(--muted); border-color: var(--line); background: rgba(255,255,255,.04); }
  .listx__iact { display: flex; gap: 4px; opacity: .4; transition: opacity .12s; flex: none; align-items: center; }
  .listx__ibtn { width: 28px; height: 28px; display: grid; place-items: center; border: 1px solid var(--line); background: transparent; color: var(--muted); border-radius: 7px; cursor: pointer; }
  .listx__ibtn:hover:not(:disabled) { color: var(--text); }
  .listx__ibtn:disabled { color: #4a4458; cursor: default; }
  .listx__ibtn :global(svg) { display: block; }
  .listx__addbtn { height: 28px; padding: 0 11px; border: 1px solid var(--line); background: var(--panel-2); color: var(--text); border-radius: 7px; font: 600 11.5px var(--font-body); cursor: pointer; white-space: nowrap; }

  .listx__d-empty, .listx__placeholder { text-align: center; color: var(--faint); }
  .listx__d-empty { padding: 60px 20px; font-size: 13px; }
  .listx__d-empty-art { width: 46px; height: 46px; margin: 0 auto 12px; border-radius: 12px; background: var(--panel-2); display: grid; place-items: center; color: #6f6885; }
  .listx__placeholder { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 40px; }
  .listx__ph-art { width: 54px; height: 54px; margin: 0 auto 14px; border-radius: 14px; background: var(--panel-2); display: grid; place-items: center; color: #6f6885; }
  .listx__ph-title { font-size: 15px; font-weight: 600; color: var(--text); margin-bottom: 6px; }
  .listx__ph-body { font-size: 13px; line-height: 1.55; margin: 0; max-width: 320px; }

  /* arc import panel */
  .listx__arc { max-width: 640px; margin: 0 auto; padding: 22px 26px 60px; }
  .listx__arc-head { display: flex; align-items: center; gap: 11px; margin-bottom: 6px; }
  .listx__arc-ico { width: 32px; height: 32px; border-radius: 9px; background: rgba(167,139,250,.15); color: #a78bfa; display: grid; place-items: center; }
  .listx__arc-title { font-family: var(--font-display); font-size: 20px; letter-spacing: .03em; }
  .listx__arc-sub { font-size: 13px; color: var(--faint); margin: 0 0 18px; line-height: 1.55; }
  .listx__arc-form { display: flex; gap: 8px; margin-bottom: 18px; }
  .listx__arc-field { position: relative; flex: 1; display: flex; align-items: center; color: var(--faint); }
  .listx__arc-field :global(svg) { position: absolute; left: 12px; pointer-events: none; }
  .listx__arc-field input { width: 100%; height: 42px; padding: 0 14px 0 38px; background: var(--ink); border: 1px solid var(--line); border-radius: 10px; color: var(--text); font: 14px var(--font-body); }
  .listx__arc-field input:focus { outline: none; border-color: var(--accent); }
  .listx__arc-go { height: 42px; padding: 0 20px; border: none; background: var(--accent); color: #fff; border-radius: 10px; font: 600 13px var(--font-body); cursor: pointer; }
  .listx__arc-hit { display: flex; align-items: center; gap: 14px; padding: 12px; border: 1px solid var(--line); border-radius: 11px; background: rgba(255,255,255,.012); margin-bottom: 10px; }
  .listx__arc-cover :global(.cover) { width: 44px; height: 60px; border-radius: 7px; }
  .listx__arc-info { flex: 1; min-width: 0; }
  .listx__arc-name { font-size: 14px; font-weight: 600; }
  .listx__arc-meta { font-size: 12px; color: var(--faint); margin-top: 3px; }
  .listx__arc-deck { font-size: 12px; color: var(--faint); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__arc-import { height: 34px; padding: 0 15px; border: 1px solid var(--line); background: var(--panel-2); color: var(--text); border-radius: 8px; font: 600 12.5px var(--font-body); cursor: pointer; flex: none; }
  .listx__arc-empty { padding: 34px; text-align: center; color: var(--faint); font-size: 13px; }


  .listx__cbl { max-width: 760px; margin: 0 auto; padding: 22px 24px 60px; }
  .listx__cbl-head { display: flex; align-items: flex-start; gap: 13px; margin-bottom: 8px; }
  .listx__cbl-ico { width: 36px; height: 36px; border-radius: 9px; flex: none; display: grid; place-items: center; background: rgba(167,139,250,.15); color: #a78bfa; }
  .listx__cbl-sub { font-size: 13px; color: var(--muted); margin: 6px 0 0; line-height: 1.6; }
  .listx__cbl-result { border: 1px solid rgba(255,194,75,.4); background: rgba(255,194,75,.05); border-radius: 13px; padding: 16px 18px; margin-top: 18px; }
  .listx__cbl-result.is-clean { border-color: rgba(95,211,138,.4); background: rgba(95,211,138,.05); }
  .listx__cbl-result-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .listx__cbl-result-ico { width: 34px; height: 34px; border-radius: 9px; flex: none; display: grid; place-items: center; color: var(--amber); background: rgba(255,194,75,.13); }
  .is-clean .listx__cbl-result-ico { color: var(--green); background: rgba(95,211,138,.13); }
  .listx__cbl-result-text { flex: 1; min-width: 160px; }
  .listx__cbl-result-title { font-size: 14.5px; font-weight: 600; }
  .listx__cbl-result-sub { font-size: 12.5px; color: var(--muted); margin-top: 3px; }
  .listx__cbl-primary { height: 36px; padding: 0 16px; border: none; background: var(--accent); color: #fff; border-radius: 8px; font: 600 12.5px var(--font-body); cursor: pointer; flex: none; }
  .listx__cbl-ghost { height: 32px; padding: 0 13px; border: 1px solid var(--line); background: var(--panel-2); color: var(--text); border-radius: 7px; font: 600 12px var(--font-body); cursor: pointer; flex: none; }
  .listx__cbl-tiles { display: flex; gap: 10px; margin-top: 14px; }
  .listx__cbl-tile { flex: 1; padding: 11px 13px; background: rgba(255,255,255,.02); border: 1px solid var(--line); border-radius: 10px; }
  .listx__cbl-tile-n { font: 700 19px var(--font-body); color: var(--green); }
  .listx__cbl-tile.is-ok { background: rgba(95,211,138,.07); border-color: rgba(95,211,138,.3); }
  .listx__cbl-tile.is-warn { background: rgba(255,194,75,.07); border-color: rgba(255,194,75,.3); }
  .listx__cbl-tile.is-warn .listx__cbl-tile-n { color: var(--amber); }
  .listx__cbl-tile-l { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--faint); margin-top: 3px; }
  .listx__cbl-unmatched { margin-top: 14px; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  .listx__cbl-unmatched-head { display: flex; align-items: center; gap: 9px; padding: 10px 13px; background: rgba(255,255,255,.02); border-bottom: 1px solid var(--line); font-size: 12.5px; color: var(--muted); }
  .listx__cbl-unmatched-head :global(svg) { color: var(--amber); flex: none; }
  .listx__cbl-unmatched-row { display: flex; align-items: center; gap: 10px; padding: 8px 13px; border-bottom: 1px solid var(--line); }
  .listx__cbl-unmatched-row:last-child { border-bottom: 0; }
  .listx__cbl-unmatched-label { flex: 1; min-width: 0; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__cbl-unmatched-why { font: 11px var(--font-mono); color: var(--faint); flex: none; }
  .listx__cbl-trunc { margin-top: 11px; font-size: 12px; color: var(--amber); }
  .listx__cbl-drop { display: flex; align-items: center; gap: 14px; margin-top: 18px; padding: 18px; border: 1px dashed #4a4266; border-radius: 13px; background: rgba(255,255,255,.012); cursor: pointer; transition: border-color .12s, background .12s; }
  .listx__cbl-drop:hover, .listx__cbl-drop.is-drag { border-color: var(--accent); background: rgba(255,45,111,.05); }
  .listx__cbl-drop.is-busy { border-color: var(--accent); cursor: progress; }
  .listx__cbl-drop input { display: none; }
  .listx__cbl-drop-ico { width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center; background: var(--panel-2); color: #a78bfa; flex: none; }
  .listx__cbl-drop-text { flex: 1; min-width: 0; }
  .listx__cbl-drop-title { display: block; font-size: 14px; font-weight: 600; }
  .listx__cbl-drop-sub { display: block; font-size: 12.5px; color: var(--faint); margin-top: 3px; }
  .listx__cbl-drop-busy { font: 12px var(--font-mono); color: var(--accent); flex: none; }
  .listx__cbl-cathead { display: flex; align-items: baseline; gap: 10px; margin: 26px 0 12px; flex-wrap: wrap; }
  .listx__cbl-cattitle { font-family: var(--font-display); font-size: 16px; letter-spacing: .03em; }
  .listx__cbl-catcount { font: 11.5px var(--font-mono); color: var(--faint); }
  .listx__cbl-catsrc { margin-left: auto; font-size: 11.5px; color: var(--faint); text-decoration: none; display: inline-flex; align-items: center; gap: 5px; }
  .listx__cbl-catsrc:hover { color: var(--text); }
  .listx__cbl-filter { margin-bottom: 10px; }
  .listx__cbl-filter input { height: 40px; border-radius: 9px; }
  .listx__cbl-crumbs { display: flex; align-items: center; gap: 3px; overflow-x: auto; scrollbar-width: none; padding-bottom: 12px; border-bottom: 1px solid var(--line); margin-bottom: 14px; }
  .listx__cbl-crumb { height: 30px; padding: 0 10px; border: none; border-radius: 7px; background: transparent; color: var(--muted); font: 600 12.5px var(--font-body); cursor: pointer; white-space: nowrap; flex: none; }
  .listx__cbl-crumb:hover { color: var(--text); }
  .listx__cbl-crumb.is-cur { background: var(--panel-2); color: var(--text); }
  .listx__cbl-sep { color: #4a4458; flex: none; display: flex; }
  .listx__cbl-searching { margin-left: auto; font: 11px var(--font-mono); color: var(--faint); flex: none; }
  .listx__cbl-error { padding: 16px; border: 1px solid rgba(255,194,75,.3); background: rgba(255,194,75,.06); border-radius: 11px; display: flex; align-items: center; gap: 11px; font-size: 12.5px; color: var(--amber); }
  .listx__cbl-error span { flex: 1; }
  .listx__cbl-folders { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 12px; }
  .listx__cbl-folder { display: flex; align-items: center; gap: 11px; padding: 11px 13px; text-align: left; background: rgba(255,255,255,.012); border: 1px solid var(--line); border-radius: 11px; cursor: pointer; color: var(--text); font: 13.5px var(--font-body); transition: background .12s, border-color .12s; }
  .listx__cbl-folder:hover { border-color: #4a4266; background: rgba(255,255,255,.03); }
  .listx__cbl-folder > :global(svg) { color: var(--faint); flex: none; }
  .listx__cbl-folder-ico { width: 32px; height: 32px; border-radius: 8px; flex: none; display: grid; place-items: center; color: var(--tone); background: color-mix(in srgb, var(--tone) 11%, transparent); border: 1px solid color-mix(in srgb, var(--tone) 27%, transparent); }
  .listx__cbl-folder-text { flex: 1; min-width: 0; }
  .listx__cbl-folder-name { display: block; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__cbl-folder-meta { display: block; font: 11px var(--font-mono); color: var(--faint); margin-top: 3px; }
  .listx__cbl-cards { display: flex; flex-direction: column; gap: 8px; }
  .listx__cbl-card { display: flex; align-items: center; gap: 13px; padding: 12px 14px; background: rgba(255,255,255,.012); border: 1px solid var(--line); border-radius: 11px; transition: background .12s, border-color .12s; }
  .listx__cbl-card:hover { border-color: #4a4266; background: rgba(255,255,255,.03); }
  .listx__cbl-card:hover .listx__cbl-import { opacity: 1; }
  .listx__cbl-pub { width: 34px; height: 34px; border-radius: 8px; flex: none; display: grid; place-items: center; font: 700 11px var(--font-mono); color: var(--tone); background: color-mix(in srgb, var(--tone) 11%, transparent); border: 1px solid color-mix(in srgb, var(--tone) 27%, transparent); }
  .listx__cbl-card-text { flex: 1; min-width: 0; }
  .listx__cbl-card-title { font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__cbl-card-meta { display: flex; align-items: center; gap: 8px; margin-top: 4px; font: 11px var(--font-mono); color: var(--faint); flex-wrap: wrap; }
  .listx__cbl-dot, .listx__cbl-crumbtxt { color: #6f6885; }
  .listx__cbl-done { font: 600 10px var(--font-body); text-transform: uppercase; letter-spacing: .04em; color: var(--green); border: 1px solid rgba(95,211,138,.4); border-radius: 5px; padding: 3px 8px; flex: none; }
  .listx__cbl-import { opacity: .45; height: 32px; padding: 0 14px; border: none; background: var(--accent); color: #fff; border-radius: 7px; font: 600 12px var(--font-body); cursor: pointer; flex: none; transition: opacity .12s; }
  .listx__cbl-import.is-again { opacity: 1; border: 1px solid var(--line); background: transparent; color: var(--muted); }
  /* Touch: no hover to reveal them, so the row actions and Import show at rest. */
  @media (hover: none), (pointer: coarse) {
    .listx__iact, .listx__cbl-import { opacity: 1; }
  }
  .listx__cbl-import:disabled { cursor: progress; }
  .listx__cbl-more { display: block; margin: 14px auto 0; height: 38px; padding: 0 20px; border: 1px solid var(--line); background: transparent; color: var(--muted); border-radius: 9px; font: 600 13px var(--font-body); cursor: pointer; }
  .listx__cbl-card .listx__cbl-ghost { opacity: .7; }
  .listx__cbl-card:hover .listx__cbl-ghost { opacity: 1; }
  /* ---- CBL preview: sticky header + rows + sticky action bar ---- */
  .listx__prevpane { display: flex; flex-direction: column; min-height: 100%; }
  .listx__prev-head { position: sticky; top: 0; z-index: 2; background: var(--ink); border-bottom: 1px solid var(--line); }
  .listx__prev-inner { max-width: 820px; margin: 0 auto; padding: 16px 24px 0; box-sizing: border-box; width: 100%; }
  .listx__prev-top { display: flex; align-items: flex-start; gap: 12px; }
  .listx__prev-back { height: 34px; padding: 0 12px; border: 1px solid var(--line); background: transparent; color: var(--muted); border-radius: 8px; font: 600 12.5px var(--font-body); cursor: pointer; display: inline-flex; align-items: center; gap: 6px; flex: none; }
  .listx__prev-back:hover { color: var(--text); }
  .listx__prev-titles { flex: 1; min-width: 0; }
  .listx__prev-tags { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
  .listx__prev-pill { font: 600 10px var(--font-body); text-transform: uppercase; letter-spacing: .06em; color: #a78bfa; border: 1px solid rgba(167,139,250,.4); border-radius: 5px; padding: 2px 8px; }
  .listx__prev-prov { font: 11px var(--font-mono); color: var(--faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__prev-name { font-family: var(--font-display); font-size: 22px; letter-spacing: .02em; margin-top: 7px; line-height: 1.15; }
  .listx__prev-sub { font-size: 12.5px; color: var(--faint); margin-top: 4px; }
  .listx__prev-stats { display: flex; gap: 9px; margin-top: 15px; overflow-x: auto; scrollbar-width: none; padding-bottom: 2px; }
  .listx__prev-stat { flex: none; min-width: 116px; background: rgba(255,255,255,.015); border: 1px solid var(--line); border-radius: 11px; padding: 10px 13px; }
  .listx__prev-stat-l { display: flex; align-items: center; gap: 6px; font-size: 10px; text-transform: uppercase; letter-spacing: .08em; color: var(--faint); white-space: nowrap; }
  .listx__prev-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tone); flex: none; }
  .listx__prev-stat-v { font: 700 20px var(--font-body); margin-top: 5px; color: var(--tone); }
  .listx__prev-segbar { display: flex; height: 9px; border-radius: 20px; overflow: hidden; background: var(--panel-2); margin-top: 13px; }
  .listx__prev-segbar .is-owned { background: var(--green); }
  .listx__prev-segbar .is-missing { background: var(--amber); }
  .listx__prev-segbar .is-byname { background: #ff8f3d; }
  .listx__prev-legend { display: flex; gap: 15px; margin-top: 8px; flex-wrap: wrap; font-size: 11.5px; color: var(--faint); }
  .listx__prev-legend span { display: inline-flex; align-items: center; gap: 6px; }
  .listx__prev-legend i { width: 8px; height: 8px; border-radius: 2px; background: var(--tone); }
  .listx__prev-legend b { color: var(--text); }
  .listx__prev-note { display: flex; gap: 10px; align-items: flex-start; margin-top: 13px; padding: 11px 13px; border: 1px solid rgba(255,194,75,.32); background: rgba(255,194,75,.06); border-radius: 10px; font-size: 12.5px; color: #e8d9b4; line-height: 1.5; }
  .listx__prev-note :global(svg) { color: var(--amber); flex: none; margin-top: 1px; }
  .listx__prev-filters { display: flex; gap: 7px; margin-top: 14px; padding-bottom: 12px; overflow-x: auto; scrollbar-width: none; }
  .listx__prev-filter, .listx__prev-group { display: inline-flex; align-items: center; gap: 7px; height: 31px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--muted); font: 600 12px var(--font-body); cursor: pointer; white-space: nowrap; flex: none; }
  .listx__prev-filter span { font: 600 10.5px var(--font-mono); color: #6f6885; }
  .listx__prev-filter.is-on { border-color: var(--accent); background: var(--accent); color: #fff; }
  .listx__prev-filter.is-on span { color: rgba(255,255,255,.85); }
  .listx__prev-group { margin-left: auto; }
  .listx__prev-group.is-on { border-color: #a78bfa; background: rgba(167,139,250,.12); color: #a78bfa; }
  .listx__prev-body { flex: 1; max-width: 820px; width: 100%; margin: 0 auto; padding: 14px 24px 24px; box-sizing: border-box; }
  .listx__prev-run { display: flex; align-items: center; gap: 10px; padding: 14px 2px 8px; }
  .listx__prev-run-series { font-size: 12.5px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__prev-run-vol, .listx__prev-run-own { font: 11px var(--font-mono); color: #6f6885; flex: none; }
  .listx__prev-run-own.is-all { color: var(--green); }
  .listx__prev-run-own.is-some { color: var(--amber); }
  .listx__prev-run-line { flex: 1; height: 1px; background: var(--line); }
  .listx__prev-run-range { font: 11px var(--font-mono); color: #4a4458; flex: none; }
  .listx__prev-row { display: flex; align-items: center; gap: 11px; padding: 8px 12px; border-bottom: 1px solid var(--line); --tone: var(--amber); }
  .listx__prev-row:hover { background: rgba(255,255,255,.03); }
  .listx__prev-row[data-st="owned"] { --tone: var(--green); }
  .listx__prev-row[data-st="byname"] { --tone: #ff8f3d; }
  .listx__prev-row:not([data-st="owned"]) { opacity: .9; }
  .listx__prev-n { width: 34px; font: 600 11px var(--font-mono); color: #6f6885; flex: none; text-align: right; }
  .listx__prev-rdot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--tone); }
  .listx__prev-rname { flex: 1; min-width: 0; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .listx__prev-rseries { color: #c3bcd4; margin-right: .35em; }   /* spacing via CSS: inline whitespace is collapsed */
  .listx__prev-rvol { color: #6f6885; font-weight: 400; margin-left: .35em; }
  .listx__prev-badge { font: 600 10px var(--font-body); text-transform: uppercase; letter-spacing: .04em; color: var(--tone); border: 1px solid color-mix(in srgb, var(--tone) 33%, transparent); background: color-mix(in srgb, var(--tone) 9%, transparent); border-radius: 5px; padding: 2px 7px; flex: none; }
  .listx__prev-trunc { margin-top: 14px; padding: 11px 13px; border: 1px solid var(--line); border-radius: 10px; font-size: 12px; color: var(--faint); text-align: center; }
  .listx__prev-foot { position: sticky; bottom: 0; z-index: 2; border-top: 1px solid var(--line); background: var(--panel); box-shadow: 0 -10px 28px rgba(0,0,0,.35); }
  .listx__prev-foot-row { display: flex; align-items: center; gap: 13px; flex-wrap: wrap; padding: 12px 24px; }
  .listx__prev-outcome { flex: 1; min-width: 200px; font-size: 12.5px; color: var(--muted); line-height: 1.5; }
  .listx__prev-cancel { height: 40px; padding: 0 15px; border: 1px solid var(--line); background: transparent; color: var(--muted); border-radius: 9px; font: 600 12.5px var(--font-body); cursor: pointer; }
  .listx__prev-import { height: 40px; padding: 0 20px; border: none; background: var(--accent); color: #fff; border-radius: 9px; font: 600 13px var(--font-body); cursor: pointer; display: inline-flex; align-items: center; gap: 8px; }
  @media (max-width: 900px) { .listx__cbl-folders { grid-template-columns: 1fr; } }

  @media (max-width: 820px) {
    .listx { display: block; }
    .listx__rail { height: 100%; border-right: none; }
    .listx__detail { display: none; height: 100%; }
    .listx.has-detail .listx__rail { display: none; }
    .listx.has-detail .listx__detail { display: flex; }
    .listx__back { display: grid; }
  }
</style>
