<script>
  import { SvelteSet } from 'svelte/reactivity';
  import { navigate } from '../lib/router.svelte.js';
  import { apiGet, apiGetOk, apiPost } from '../lib/api.js';
  import { pollInterval } from '../lib/poll.js';
  import { subscribe } from '../lib/events.svelte.js';
  import { loadCollection } from '../lib/store.svelte.js';
  import { notify } from '../lib/toasts.svelte.js';
  import { fmt, weekOfYear, shiftWeek, fmtAgo, fmtDay } from '../lib/util.js';
  import { t } from '../lib/i18n.svelte.js';
  import Badge from './Badge.svelte';
  import { can, isTrusted } from '../lib/auth.svelte.js';
  import Icon from '../lib/Icon.svelte';
  import { hscroll } from '../lib/hscroll.js';
  import { openAddModal } from './AddModal.svelte';

  let { active = false } = $props();

  let st = $state({ running: false });
  let filter = $state('all'); // 'all' | 'mine'
  let singles = $state(true); // hide collected editions (trades, hardcovers, omnibuses) by default
  let timer = null;

  // Releases queued from this drawer, keyed seriesId#number — shows a live
  // "queued" badge, and survives the ownership refetches below.
  const queued = new SvelteSet();
  const relKey = (m) => `${m.seriesId}#${m.number}`;

  async function pollReleases() {
    let next;
    try { next = await apiGetOk('/api/releases'); } catch { return; } // server restarting: poll again
    st = next;
    if (!next.running) {
      stopPolling();
      if (!next.error) loadCollection();
    }
  }
  function startPolling() {
    stopPolling();
    timer = pollInterval(pollReleases, 900);
    pollReleases();
  }
  function stopPolling() { if (timer) { clearInterval(timer); timer = null; } }

  // Re-pull ownership when downloads land (status counts move on import) — a
  // release grabbed here flips queued → owned without a manual refresh.
  async function refreshOwnership() {
    if (st.running) return;
    let cur;
    try { cur = await apiGetOk('/api/releases'); } catch { return; }
    if (!cur.running && cur.releases) {
      st = cur;
      for (const m of cur.releases) if (m.owned) queued.delete(relKey(m));
    }
  }

  $effect(() => {
    if (!active) return;
    let gone = false; // closed again before the first answer
    (async () => {
      let cur;
      try { cur = await apiGetOk('/api/releases'); } catch { cur = { running: true }; }
      if (gone) return;
      if (!cur.running && !cur.releases) await apiPost('/api/releases/check'); // first open → run it
      if (gone) return;
      st = cur.running || cur.releases ? cur : { running: true };
      startPolling();
    })();
    const un = subscribe('status', refreshOwnership);
    return () => { gone = true; stopPolling(); un(); };
  });

  // Check a specific week (or the provider's default — this week — with no body).
  async function checkWeek(target) {
    await apiPost('/api/releases/check', target || {});
    st = { running: true };
    startPolling();
  }
  const refresh = () => checkWeek(st.week ? { week: st.week, year: st.year } : null);

  const nowWeek = $derived(weekOfYear(new Date()));
  const onThisWeek = $derived(!st.week || (st.week === nowWeek.week && st.year === nowWeek.year));
  function step(delta) {
    if (!st.week || st.running) return;
    checkWeek(shiftWeek(st.week, st.year, delta));
  }

  const all = $derived(st.releases || []);
  const mineCount = $derived(all.filter((r) => r.tracked).length);
  const collectedCount = $derived(all.filter((r) => r.collected).length);
  const items = $derived((filter === 'mine' ? all.filter((r) => r.tracked) : all).filter((r) => !singles || !r.collected));
  // Untracked and unresolved: open Add with the series name + start year, which
  // is what the ComicVine search needs to land on the right volume.
  const findSeries = (m) => openAddModal({ query: [m.series, m.seriesYear].filter(Boolean).join(' ') });

  // Grouped view: your tracked series first as one section, then the rest
  // bucketed by publisher (the list arrives tracked-first, publisher-sorted).
  const groups = $derived.by(() => {
    const mine = items.filter((r) => r.tracked);
    const rest = items.filter((r) => !r.tracked);
    const out = [];
    if (mine.length) out.push({ name: t('releasesDrawer.inYourCollection'), mine: true, items: mine });
    let cur = null;
    for (const r of rest) {
      const pub = r.publisher || t('releasesDrawer.otherPublisher');
      if (!cur || cur.name !== pub) { cur = { name: pub, mine: false, items: [] }; out.push(cur); }
      cur.items.push(r);
    }
    return out;
  });

  // Lazy cover fill: rows without cached art fetch their issue's cover through
  // the app (read-through to the metadata server; cached in the DB after the
  // first view). Small concurrency, one attempt per issue per session.
  const covers = $state({});       // issueId -> url (fetched this session)
  const coverTried = new Set();
  let coverQueue = [];
  let coverActive = 0;
  function pumpCovers() {
    while (coverActive < 4 && coverQueue.length) {
      const id = coverQueue.shift();
      coverActive++;
      apiGet('/api/issue/' + id)
        .then((info) => { if (info?.image_url) covers[id] = info.image_url; })
        .catch(() => {})
        .finally(() => { coverActive--; pumpCovers(); });
    }
  }
  $effect(() => {
    if (st.running) return;
    for (const r of items) {
      if (r.cover || !r.issueId || coverTried.has(r.issueId)) continue;
      coverTried.add(r.issueId);
      coverQueue.push(r.issueId);
    }
    pumpCovers();
  });
  const coverOf = (m) => m.cover || (m.issueId && covers[m.issueId]) || null;
  const statusText = $derived.by(() => {
    if (st.running) return onThisWeek ? t('releasesDrawer.checkingThisWeek') : t('releasesDrawer.checking');
    if (st.error) return t('releasesDrawer.error', { error: st.error });
    const age = st.checkedAt ? Date.now() - new Date(st.checkedAt).getTime() : null;
    const when = age == null ? '' : (age < 60000 ? t('releasesDrawer.checkedJustNow') : t('releasesDrawer.checkedAgo', { time: fmtAgo(age) }));
    return st.week ? t('releasesDrawer.statusLine', { week: st.week, year: st.year, releases: fmt(all.length), mine: fmt(mineCount), checked: when }) : '';
  });

  async function downloadRelease(m) {
    const r = await apiPost('/api/releases/download', { seriesId: m.seriesId, number: m.number });
    if (r.error) { notify(r.error, 'error'); return false; }
    queued.add(relKey(m));
    notify(t('releasesDrawer.queuedIssue', { series: m.series, number: m.number }), 'ok');
    return true;
  }

  // Bulk-grab every eligible tracked release in the current view: tracked
  // (untracked series can't download), not owned, not already queued here.
  // Uses the same per-release endpoint; one summary toast instead of a storm.
  let bulkBusy = $state(false);
  const bulkEligible = $derived(items.filter((m) => m.tracked && m.seriesId && !m.owned && !queued.has(relKey(m))));
  async function downloadAllMissing() {
    if (bulkBusy || !bulkEligible.length) return;
    bulkBusy = true;
    let ok = 0, failed = 0;
    for (const m of bulkEligible) {
      try {
        const r = await apiPost('/api/releases/download', { seriesId: m.seriesId, number: m.number });
        if (r.error) { failed++; continue; }
        queued.add(relKey(m));
        ok++;
      } catch { failed++; }
    }
    bulkBusy = false;
    notify(failed ? t('releasesDrawer.queuedWithFailures', { ok, failed }) : t('releasesDrawer.queuedN', { count: ok }), failed ? 'error' : 'ok');
  }

  async function addRelease(m) {
    m._adding = true;
    try {
      // The release IS the issue the user wants — pass it so "only the issues
      // that were asked for" can scope the download to it.
      const r = await apiPost('/api/collection/add-cv', { comicvineId: m.cvId, cvIssueIds: m.issueId ? [m.issueId] : [], reason: 'release' });
      if (r?.error) { notify(t('releasesDrawer.addFailed', { error: r.error }), 'error'); m._adding = false; return; }
      m._added = true;
      loadCollection();
    } catch { notify(t('releasesDrawer.addFailedUnreachable'), 'error'); m._adding = false; }
  }
</script>

{#if active}
  <section id="releases-drawer" class="page">
    <div class="page__inner">
      <div class="page__head">
        <h3>{onThisWeek ? t('releasesDrawer.titleThisWeek') : st.week ? t('releasesDrawer.titleWeek', { week: st.week, year: st.year }) : t('releasesDrawer.title')}</h3>
      </div>
      <div class="drawer__controls">
        <button class="btn btn--ghost btn--sm" title={t('releasesDrawer.previousWeek')} disabled={!st.week || st.running} onclick={() => step(-1)}><Icon name="chevron-left" /></button>
        <button class="btn btn--ghost btn--sm" title={t('releasesDrawer.nextWeek')} disabled={!st.week || st.running} onclick={() => step(1)}><Icon name="chevron-right" /></button>
        {#if !onThisWeek}
          <button class="btn btn--ghost btn--sm" disabled={st.running} onclick={() => checkWeek(null)}>{t('releasesDrawer.thisWeek')}</button>
        {/if}
        <span id="releases-status" class="muted">{statusText}</span>
        <button id="releases-refresh" class="btn btn--ghost" onclick={refresh}>{t('common.refresh')}</button>
      </div>
      <div class="releases-filters" id="releases-filters" use:hscroll>
        <button class="filter__btn" class:is-active={filter === 'all'} onclick={() => { filter = 'all'; }}>{t('releasesDrawer.filterAll')}</button>
        <button class="filter__btn" class:is-active={filter === 'mine'} onclick={() => { filter = 'mine'; }}>{t('releasesDrawer.filterInCollection')}</button>
        {#if collectedCount}
          <button class="filter__btn" class:is-active={!singles} title={singles ? t('releasesDrawer.collectedHidden', { count: collectedCount }) : t('releasesDrawer.collectedShown')}
            onclick={() => { singles = !singles; }}>{t('releasesDrawer.collectionsN', { count: collectedCount })}</button>
        {/if}
        {#if bulkEligible.length}
          <button class="btn btn--ghost btn--sm" disabled={bulkBusy} title={t('releasesDrawer.downloadAllTitle')} onclick={downloadAllMissing}>
            <Icon name="download" /> {bulkBusy ? t('releasesDrawer.queueing') : t('releasesDrawer.downloadAllN', { count: bulkEligible.length })}</button>
        {/if}
      </div>
      <div id="releases-list" class="queue-list">
        {#if st.running}
          <!-- checking… -->
        {:else if st.error}
          <div class="queue-empty">{t('releasesDrawer.providerUnreachable')}</div>
        {:else if !items.length}
          <div class="queue-empty">{filter === 'mine' ? t('releasesDrawer.nothingTrackedShips') : t('releasesDrawer.noReleases')}</div>
        {:else}
          {#each groups as g (g.name)}
            <div class="rel-group__head" class:rel-group__head--mine={g.mine}>
              <span>{g.name}</span><span class="rel-group__count">{g.items.length}</span>
            </div>
            {#each g.items as m, i (g.name + i)}
              {@const cover = coverOf(m)}
              <div class="queue-item rel-item" class:release--tracked={m.tracked}
                style={m.tracked ? 'cursor:pointer' : ''}
                onclick={() => { if (m.tracked) navigate('/volume/' + m.seriesId); }} role="button" tabindex="0"
                onkeydown={(e) => { if (e.key === 'Enter' && m.tracked) navigate('/volume/' + m.seriesId); }}>
                <div class="rel-thumb">
                  {#if cover}<img src={cover} alt="" loading="lazy" />
                  {:else}<span class="rel-thumb__ph">#{m.number ?? '?'}</span>{/if}
                </div>
                <div class="queue-item__main">
                  <div class="queue-item__series">{m.series}{#if m.seriesYear} <span class="rel-year">({m.seriesYear})</span>{/if}{#if m.volume && m.volume !== '1'} <span class="rel-year">{t('releasesDrawer.vol', { volume: m.volume })}</span>{/if} <span class="rel-num">#{m.number ?? '?'}</span>
                    {#if m.isNew}<span class="coll-badge coll-badge--cv">{t('releasesDrawer.new')}</span>{/if}
                    {#if m.collected}<span class="coll-badge" title={t('releasesDrawer.collectedEdition')}>{m.type}</span>{/if}</div>
                  {#if m.title}<div class="rel-story">{m.title}</div>{/if}
                  <div class="queue-item__title">{g.mine && m.publisher ? m.publisher + ' · ' : ''}{m.shipdate ? t('releasesDrawer.ships', { date: fmtDay(m.shipdate) }) : ''}{m.coverdate ? t('releasesDrawer.coverDate', { date: fmtDay(m.coverdate) }) : ''}</div>
                </div>
                {#if m.tracked}
                  <span>
                    {#if m.owned}<span class="badge badge--done"><span class="dot"></span>{t('releasesDrawer.owned')}</span>
                    {:else if queued.has(relKey(m))}<Badge status="queued" />
                    {:else}<span class="badge badge--queued"><span class="dot"></span>{t('releasesDrawer.missing')}</span>{/if}
                  </span>
                  {#if !m.owned && !queued.has(relKey(m)) && can('downloads.grab')}
                    <!-- Close the loop: download the missing release right here. -->
                    <button class="btn btn--ghost btn--icon" title={t('releasesDrawer.downloadThisIssue')} disabled={m._busy}
                      onclick={async (e) => { e.stopPropagation(); m._busy = true; if (!(await downloadRelease(m))) m._busy = false; }}><Icon name="download" /></button>
                  {/if}
                {:else if m.cvId && isTrusted()}
                  <button class="btn btn--ghost btn--sm" disabled={m._adding}
                    onclick={(e) => { e.stopPropagation(); addRelease(m); }}>{#if m._added}{t('releasesDrawer.added')}{:else if m._adding}{t('releasesDrawer.adding')}{:else}<Icon name="plus" /> {t('common.add')}{/if}</button>
                {:else if !m.cvId && isTrusted()}
                  <!-- Not in the metadata source yet as far as the feed knows: search by name + year. -->
                  <button class="btn btn--ghost btn--sm" title={t('releasesDrawer.findTitle')} onclick={(e) => { e.stopPropagation(); findSeries(m); }}><Icon name="search" /> {t('releasesDrawer.find')}</button>
                {/if}
              </div>
            {/each}
          {/each}
        {/if}
      </div>
    </div>
  </section>
{/if}
