<script>
  import { untrack } from 'svelte';
  import { route, navigate, goBack, OVERLAY_PATHS, activeDrawer } from './lib/router.svelte.js';
  import { rail, railSelect, detail, flags, loadCollection, openVolume, clearDetail, loadFlags, loadSources, startOpsTracking, librarySort, PLACEHOLDER_TITLE } from './lib/store.svelte.js';
  import Icon from './lib/Icon.svelte';
  import { startStatusPolling } from './lib/status.svelte.js';
  import { startEvents } from './lib/events.svelte.js';
  import { loadClientPlugins } from './lib/plugins.svelte.js';
  import { closeTopModal } from './lib/modals.svelte.js';
  import { t } from './lib/i18n.svelte.js';

  import Header from './components/Header.svelte';
  import Sidebar from './components/Sidebar.svelte';
  import LibraryPage from './components/LibraryPage.svelte';
  import SeriesDetail from './components/SeriesDetail.svelte';
  // Settings, System (the tools grid) and Profile hold plugin mount points,
  // so they load with the app; the other section pages are their own chunks
  // (LazyPage), fetched on first open.
  import SettingsPage from './components/SettingsPage.svelte';
  import SystemPage from './components/SystemPage.svelte';
  import ProfilePage from './components/ProfilePage.svelte';
  import LazyPage from './components/LazyPage.svelte';
  import LoginPage from './components/LoginPage.svelte';
  import AccountModal from './components/AccountModal.svelte';
  import HelpModal from './components/HelpModal.svelte';
  import { auth, loadMe, can } from './lib/auth.svelte.js';
  import AddModal from './components/AddModal.svelte';
  import CvPickerModal from './components/CvPickerModal.svelte';
  import IssueModal from './components/IssueModal.svelte';
  import FeaturingModal from './components/FeaturingModal.svelte';
import EditMetadataModal from './components/EditMetadataModal.svelte';
  import SourceSearchModal from './components/SourceSearchModal.svelte';
  import PackSearchModal from './components/PackSearchModal.svelte';
  import IndexerModal from './components/IndexerModal.svelte';
  import DialogModal from './components/DialogModal.svelte';
  import Toasts from './components/Toasts.svelte';
  import ContextMenu from './components/ContextMenu.svelte';

  const PAGES = {
    wanted: () => import('./components/WantedPage.svelte'),
    history: () => import('./components/HistoryPage.svelte'),
    stats: () => import('./components/StatsPage.svelte'),
    import: () => import('./components/ImportPage.svelte'),
    plugins: () => import('./components/PluginsPage.svelte'),
    queue: () => import('./components/QueuePage.svelte'),
    releases: () => import('./components/ReleasesDrawer.svelte'),
    users: () => import('./components/UsersPage.svelte'),
    lists: () => import('./components/ListsPage.svelte'),
  };
  const loadOnboarding = () => import('./components/Onboarding.svelte');
  const onboardingOpen = $derived(flags.needsOnboarding || new URLSearchParams(route.search).has('onboarding'));

  // Section pages stay mounted once shown (plugin slots inject into the eager
  // ones) — a body class picks which one is visible (app.css hides .home under it).
  const PAGE_CLASSES = {
    '/settings': 'settings', '/system': 'systempage',
    '/wanted': 'wanted', '/history': 'history', '/stats': 'stats', '/import': 'import',
    '/queue': 'queuepage', '/releases': 'releasespage', '/plugins': 'pluginspage',
    '/users': 'userspage', '/lists': 'listspage', '/profile': 'profilepage',
  };

  // Route-level permission guard. Section pages are always mounted, so a user
  // could otherwise reach a page by typing its URL even with the nav link
  // hidden. The server still enforces every action; this keeps the UI honest by
  // bouncing anyone who lacks the page's permission back to the library.
  const PAGE_PERMS = {
    '/settings': 'settings.manage', '/users': 'users.manage', '/plugins': 'plugins.manage',
    '/import': 'library.manage',
    '/wanted': 'downloads.grab', '/queue': 'downloads.grab',
    '/releases': 'downloads.grab', '/history': 'downloads.grab',
  };
  // A page the account can't open shows an access notice in place, rather
  // than silently landing on Home (which read as "the link is broken").
  // System bundles Jobs/Tools (system.jobs) and Logs (system.logs) — either
  // grants access; the page hides the tabs the user can't see.
  const denied = $derived.by(() => {
    if (!authed) return false;
    if (route.path === '/system') return !can('system.jobs') && !can('system.logs');
    const need = PAGE_PERMS[route.path];
    return !!(need && !can(need));
  });

  const overlay = $derived(OVERLAY_PATHS.includes(route.path));
  const volumeId = $derived.by(() => {
    const m = route.path.match(/^\/volume\/(\d+)/);
    return m ? Number(m[1]) : null;
  });
  // The URLs this app renders itself. Anything else is a typo or a stale link —
  // and gets told so, instead of quietly showing Home.
  const KNOWN_PATHS = new Set(['/', '/system', '/profile', '/jobs', '/tools', '/logs', ...OVERLAY_PATHS]);
  const unknown = $derived(!volumeId && !KNOWN_PATHS.has(route.path));
  // Section pages only load their data when they are the page being shown.
  const page = $derived(denied || unknown ? null : route.path);

  // Browser tab, history and Back button name the page, not just the app.
  // Catalog keys, resolved inside the effect so the tab title follows the
  // language.
  const PAGE_TITLES = {
    '/settings': 'app.pageSettings', '/system': 'app.pageSystem', '/wanted': 'app.pageWanted', '/queue': 'app.pageQueue', '/releases': 'app.pageReleases',
    '/history': 'app.pageHistory', '/lists': 'app.pageLists', '/import': 'app.pageImport', '/stats': 'app.pageStats', '/plugins': 'app.pagePlugins',
    '/users': 'app.pageUsers', '/profile': 'app.pageProfile',
  };
  $effect(() => {
    let name = PAGE_TITLES[route.path] ? t(PAGE_TITLES[route.path]) : '';
    if (volumeId) name = detail.series?.title && detail.series.title !== PLACEHOLDER_TITLE ? detail.series.title : t('app.pageSeries');
    else if (unknown) name = t('app.notFoundTitle');
    else if (route.path === '/' && route.search.includes('collections=1')) name = t('app.pageCollections');
    document.title = name ? `${name} · ${t('common.appName')}` : t('common.appName');
  });

  // Queue/Releases were drawers (?drawer=) for a while — keep old links working.
  $effect(() => {
    const d = activeDrawer(route.search);
    if (d === 'queue' || d === 'releases') navigate('/' + d, { replace: true });
  });

  // Jobs/Tools/Logs merged into the System page — keep old links/bookmarks
  // working by redirecting to the matching System tab.
  $effect(() => {
    const tab = { '/jobs': 'jobs', '/tools': 'tools', '/logs': 'logs' }[route.path];
    if (tab) navigate('/system?tab=' + tab, { replace: true });
  });

  $effect(() => {
    for (const cls of Object.values(PAGE_CLASSES)) {
      document.body.classList.toggle(cls, PAGE_CLASSES[page] === cls); // a denied/unknown page shows the notice, not the section
    }
  });

  // The rail reflects ?filter/?q on every route change. Other pages keep their
  // own query keys (wf/find/src/level/cat) — only reload the collection when
  // the rail's own params actually changed.
  let lastRail = null;
  $effect(() => {
    if (!authed) return;
    const p = new URLSearchParams(route.search);
    const filter = p.get('filter') || 'all';
    const q = p.get('q') || '';
    // A search opens on its best matches; the saved sort is for browsing.
    const sort = p.get('sort') || (q ? 'relevance' : librarySort());
    const library = p.get('library') || '';
    const facet = p.get('facet') || '';
    const collections = p.get('collections') === '1';
    if (lastRail === filter + '\n' + q + '\n' + sort + '\n' + library + '\n' + facet + '\n' + collections) return;
    lastRail = filter + '\n' + q + '\n' + sort + '\n' + library + '\n' + facet + '\n' + collections;
    rail.filter = filter;
    rail.search = q;
    rail.sort = sort;
    rail.library = library ? Number(library) : null;
    rail.facet = facet;
    rail.collections = collections;
    untrack(() => loadCollection());
  });

  // /volume/:id opens the detail; leaving it (not into an overlay) clears it.
  $effect(() => {
    if (!authed) return;
    if (volumeId) untrack(() => { openVolume(volumeId); });
    else if (!overlay) untrack(() => clearDetail());
  });

  // Boot: resolve the session FIRST, then start services — the SSE stream,
  // polls, and plugin assets are all authenticated, so starting them logged
  // out would just spray 401s at the login screen. Open mode (no accounts yet)
  // is NOT "authed": a fresh install must create the admin before the app runs,
  // so services don't start and the app doesn't render until a real user exists.
  const authed = $derived(auth.ready && !!auth.user);
  let servicesStarted = false;
  loadMe();
  $effect(() => {
    if (!authed || servicesStarted) return;
    servicesStarted = true;
    startEvents();
    startStatusPolling();
    // Settings and the scan/tag/match progress feeds are admin-side; a viewer
    // asking for them only produced 403s in the console.
    if (can('library.manage')) startOpsTracking();
    if (can('settings.manage')) loadFlags();
    else if (can('downloads.grab')) loadSources();
    loadClientPlugins();
    // Warm the section-page chunks once the app is idle, so the first click
    // on one doesn't wait on the network (fetch only; nothing mounts).
    const warm = () => { for (const load of Object.values(PAGES)) load().catch(() => {}); };
    if ('requestIdleCallback' in window) requestIdleCallback(warm, { timeout: 5000 }); else setTimeout(warm, 3000);
    // The rail effect above loads the collection as soon as auth resolves
    // (it watches `authed` too), so a second call here fetched page 1 and
    // the chip counts twice on every reload — ~200 KB and two round trips
    // for nothing.
  });

  // ---- Keyboard: Escape closes the topmost modal, else backs out of a
  // section page; "/" focuses the search box. ----
  function onKeydown(e) {
    if (e.key === 'Escape') {
      if (closeTopModal()) return;
      if (rail.selecting) { rail.selecting = false; railSelect.clear(); return; }
      if (OVERLAY_PATHS.includes(location.pathname)) goBack();
      return;
    }
    if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) {
      e.preventDefault();
      document.getElementById('search')?.focus();
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

{#if !auth.ready}
  <div class="authgate"><div class="authgate__card"><div class="brand"><span class="brand__logo">BACKISSUE</span></div></div></div>
{:else if auth.openMode}
  <!-- First run: no accounts exist yet. Force creating the admin before the
       app is usable — a fresh install never sits in an open, unsecured state. -->
  <LoginPage mode="secure" />
{:else if !authed}
  <LoginPage />
{:else}
<div class="shell">
  <Sidebar />
  <div class="shell__main">
    <Header />
    <main class="content">
      {#if denied || unknown}
        <div class="nopage" id="nopage">
          <div class="nopage__card">
            <div class="nopage__art"><Icon name={denied ? 'shield' : 'search'} size={24} /></div>
            <div class="nopage__title">{denied ? t('app.noAccessTitle') : t('app.notFoundTitle')}</div>
            <div class="nopage__text">{denied ? t('app.noAccessText') : t('app.notFoundText')}</div>
            <div class="nopage__code">{route.path}</div>
            <div class="nopage__actions"><button class="btn" onclick={() => navigate('/')}><Icon name="home" size={14} /> {t('app.goHome')}</button></div>
          </div>
        </div>
      {/if}
      <div class="home" hidden={denied || unknown}>
        <div class="home__pane" hidden={!!volumeId}><LibraryPage /></div>
        <div class="home__pane" hidden={!volumeId}><SeriesDetail /></div>
      </div>

      <SettingsPage active={page === '/settings'} />
      <SystemPage active={page === '/system'} />
      <LazyPage load={PAGES.wanted} active={page === '/wanted'} />
      <LazyPage load={PAGES.history} active={page === '/history'} />
      <LazyPage load={PAGES.stats} active={page === '/stats'} />
      <LazyPage load={PAGES.import} active={page === '/import'} />
      <LazyPage load={PAGES.plugins} active={page === '/plugins'} />

      <LazyPage load={PAGES.queue} active={page === '/queue'} />
      <LazyPage load={PAGES.releases} active={page === '/releases'} />
      <LazyPage load={PAGES.users} active={page === '/users'} />
      <LazyPage load={PAGES.lists} active={page === '/lists'} />
      <ProfilePage active={page === '/profile'} />
    </main>
  </div>
</div>
{/if}

<AddModal />
<AccountModal />
<HelpModal />
<CvPickerModal />
<IssueModal />
<FeaturingModal />
<EditMetadataModal />
<SourceSearchModal />
<PackSearchModal />
<IndexerModal />
<DialogModal />
<LazyPage load={loadOnboarding} active={onboardingOpen} />

<Toasts />
<ContextMenu />
