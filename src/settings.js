// User-tunable settings, persisted to settings.json and merged over config.
// Mutating the shared `config` object lets every module pick up changes live.
import fs from 'node:fs';
import path from 'node:path';
import config from './config.js';
import { registeredSettings, registeredJobs } from './plugins.js';
import { metadataSourceIds } from './metadata.js';
import { hoursToCron } from './cron.js';

// settings.json lives alongside the database in the writable data dir (config
// resolves DATA_DIR), so a relocated/mounted data volume keeps settings too.
const FILE = path.join(config.dataDir, 'settings.json');

// Write settings.json whole or not at all: a crash mid-write must never leave
// a torn file (which the next boot could not read).
function writeSettingsFile(obj) {
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, FILE);
}

export const SETTING_FIELDS = {
  crawlConcurrency:    { type: 'int', min: 1, max: 16 },
  downloadConcurrency: { type: 'int', min: 1, max: 16 },
  toolsConcurrency:    { type: 'int', min: 1, max: 16 },
  actionDelayMs:       { type: 'int', min: 0, max: 10000 },
  imageDelayMs:        { type: 'int', min: 0, max: 10000 },
  downloadsDir:        { type: 'string' },
  format:              { type: 'enum', values: ['cbz', 'pdf'] },
  windowMode:          { type: 'enum', values: ['visible', 'hidden', 'headless'] },
  tagOnDownload:       { type: 'enum', values: ['off', 'on'] },
  // Where tags are written: into the archive (default) or as a <basename>.xml
  // sidecar that leaves the archive byte-identical (seeding/share-safe).
  // Libraries can override per-library (libraries.tag_placement).
  tagPlacement:        { type: 'enum', values: ['embed', 'sidecar'] },
  comictaggerPath:     { type: 'string' }, // legacy (ComicTagger removed); tolerated so old settings.json loads
  comicvineKeys:       { type: 'string', allowEmpty: true },
  cvBaseUrl:           { type: 'string', allowEmpty: true },
  // Where metadata comes from: the hosted BackIssue metadata service (zero
  // setup, cached + enriched) or ComicVine directly with the user's own key.
  metadataSource:      { type: 'enum', values: metadataSourceIds }, // built-ins + plugin providers
  // The providers in use, best first ("hosted,bnf"); see metadata.js. Kept
  // as typed so a plugin's id survives a boot where that plugin is absent;
  // `metadataSource` mirrors its first entry for older readers.
  metadataSources:     { type: 'string', allowEmpty: true },
  // Self-provisioned key for the hosted metadata service (issued on first
  // use; not user-facing).
  metadataInstanceKey: { type: 'string', allowEmpty: true },
  metronUser:          { type: 'string', allowEmpty: true },
  metronPass:          { type: 'string', allowEmpty: true },
  cvEnrich:            { type: 'bool' },
  cvEnrichDefaultApplied: { type: 'bool' },   // one-time: the default flipped on
  // One FlareSolverr for every source that needs to get past Cloudflare —
  // it is a service the user runs, not a property of any one site, so asking
  // for it per source made people configure the same URL repeatedly.
  flaresolverrUrl:     { type: 'string', allowEmpty: true },
  // Where the installable download sites are listed (the plugin catalog's twin).
  sourceCatalogUrl:    { type: 'string', allowEmpty: true },
  // Manga search content ceiling (each level includes the ones below it).
  mangaRating:         { type: 'enum', values: ['safe', 'suggestive', 'erotica', 'pornographic'] },
  disabledPlugins:     { type: 'string', allowEmpty: true }, // comma-separated plugin names skipped at boot
  allowRegistration:   { type: 'bool' }, // self-service signups (new accounts start as viewers)
  passwordLoginDisabled: { type: 'bool' }, // SSO-only: hide the password form (admins keep an escape hatch)
  // Legacy single-account basic auth — replaced by the user system. Tolerated
  // so old settings.json files load; the boot migration converts them to the
  // first admin user and then blanks them.
  authUser:            { type: 'string', allowEmpty: true },
  authPass:            { type: 'string', allowEmpty: true },
  // notifyWebhookUrl/notifyWebhookEvents moved to the notifications hub plugin,
  // which registers the SAME keys — existing saved values carry over untouched
  // (and survive on disk while the plugin is absent, per saveSettings' merge).
  releaseProviderUrl:  { type: 'string', allowEmpty: true },
  releaseCheckCron:    { type: 'string', allowEmpty: true },
  releaseCheckEnabled: { type: 'bool' },
  updatesCheckCron:    { type: 'string', allowEmpty: true },
  updatesCheckEnabled: { type: 'bool' },
  cvMatchCron:         { type: 'string', allowEmpty: true },
  cvMatchEnabled:      { type: 'bool' },
  crawlCron:           { type: 'string', allowEmpty: true },
  crawlEnabled:        { type: 'bool' },
  wantedSearchCron:    { type: 'string', allowEmpty: true },
  wantedSearchEnabled: { type: 'bool' },
  wantedSearchBatch:   { type: 'int', min: 1, max: 200 },
  recentSearchCron:    { type: 'string', allowEmpty: true },
  recentSearchEnabled: { type: 'bool' },
  recentSearchDays:    { type: 'int', min: 1, max: 90 },
  rssWatchCron:        { type: 'string', allowEmpty: true },
  rssWatchEnabled:     { type: 'bool' },
  backupCron:          { type: 'string', allowEmpty: true },
  backupEnabled:       { type: 'bool' },
  autoDownloadOnAdd:   { type: 'bool' }, // adding a volume queues its issues immediately
  defaultMonitor:      { type: 'enum', values: ['all', 'new', 'none'] }, // policy for series entering the library
  addDownloadOnlyRequested: { type: 'bool' }, // …only the issues that prompted the add, when known
  zeroDayCron:         { type: 'string', allowEmpty: true },
  zeroDayEnabled:      { type: 'bool' },
  // Legacy hour-cadence keys, tolerated so old settings.json files load; migrated
  // to the Cron keys in loadSettings.
  releaseCheckHours:   { type: 'int', min: 0, max: 720 },
  updatesCheckHours:   { type: 'int', min: 0, max: 720 },
  cvMatchHours:        { type: 'int', min: 0, max: 720 },
  crawlHours:          { type: 'int', min: 0, max: 720 },
  tagStagingDir:       { type: 'string' }, // legacy
  tagConcurrency:      { type: 'int', min: 1, max: 16 }, // legacy
  scanDir:             { type: 'string' },
  updatePages:         { type: 'int', min: 1, max: 100 },
  libraryDir:          { type: 'string' }, // legacy: seeds rootFolders (see loadSettings)
  libraryConcurrency:  { type: 'int', min: 1, max: 32 },
  rootFolders:         { type: 'string', allowEmpty: true },
  folderPattern:       { type: 'string', allowEmpty: true }, // library org (blank = default)
  filePattern:         { type: 'string', allowEmpty: true },
  renameDownloads:     { type: 'bool' }, // off = downloads keep the source's filename
  convertToCbz:        { type: 'bool' }, // one-image-per-page PDF/EPUB downloads become CBZ
  onboardingDone:      { type: 'bool' },
  // Download sources
  sourcePriority:          { type: 'string', allowEmpty: true },
  usenetEnabled:           { type: 'bool' },
  newznabIndexers:         { type: 'string', allowEmpty: true },
  nzbClient:               { type: 'enum', values: ['sabnzbd', 'nzbget'] },
  nzbClientHost:           { type: 'string', allowEmpty: true },
  nzbClientUrlBase:        { type: 'string', allowEmpty: true },
  nzbClientPort:           { type: 'int', min: 1, max: 65535 },
  nzbClientSsl:            { type: 'bool' },
  nzbClientUrl:            { type: 'string', allowEmpty: true }, // legacy: migrated to host/port (see loadSettings)
  nzbClientApiKey:         { type: 'string', allowEmpty: true },
  nzbClientUser:           { type: 'string', allowEmpty: true },
  nzbClientPass:           { type: 'string', allowEmpty: true },
  nzbCategory:             { type: 'string', allowEmpty: true },
  usenetCompleteDir:       { type: 'string', allowEmpty: true },
  usenetCompleteDirRemote: { type: 'string', allowEmpty: true },
  usenetPollSeconds:       { type: 'int', min: 5, max: 600 },
  usenetTimeoutMinutes:    { type: 'int', min: 1, max: 1440 },
  // Torrent source
  torrentEnabled:          { type: 'bool' },
  torznabIndexers:         { type: 'string', allowEmpty: true },
  torrentClient:           { type: 'enum', values: ['qbittorrent', 'transmission', 'deluge'] },
  qbHost:                  { type: 'string', allowEmpty: true },
  qbUrlBase:               { type: 'string', allowEmpty: true },
  qbPort:                  { type: 'int', min: 1, max: 65535 },
  qbSsl:                   { type: 'bool' },
  qbUser:                  { type: 'string', allowEmpty: true },
  qbPass:                  { type: 'string', allowEmpty: true },
  trHost:                  { type: 'string', allowEmpty: true },
  trUrlBase:               { type: 'string', allowEmpty: true },
  trPort:                  { type: 'int', min: 1, max: 65535 },
  trSsl:                   { type: 'bool' },
  trUser:                  { type: 'string', allowEmpty: true },
  trPass:                  { type: 'string', allowEmpty: true },
  delugeHost:              { type: 'string', allowEmpty: true },
  delugeUrlBase:           { type: 'string', allowEmpty: true },
  delugePort:              { type: 'int', min: 1, max: 65535 },
  delugeSsl:               { type: 'bool' },
  delugePass:              { type: 'string', allowEmpty: true },
  torrentCategory:         { type: 'string', allowEmpty: true },
  torrentCompleteDir:      { type: 'string', allowEmpty: true },
  torrentCompleteDirRemote:{ type: 'string', allowEmpty: true },
  torrentPollSeconds:      { type: 'int', min: 5, max: 600 },
  torrentTimeoutMinutes:   { type: 'int', min: 1, max: 1440 },
  zeroDayCheckHours:       { type: 'int', min: 0, max: 720 },
  zeroDayQuery:            { type: 'string', allowEmpty: true },
  zeroDayAddNew:           { type: 'bool' },
};

// A plugin job's schedule lives in <base>Cron + <base>Enabled, named from its
// scheduleKey ('shelvesRebuildHours' → shelvesRebuildCron/Enabled), the same
// way the scheduler reads it. Declared here so a Jobs page edit persists
// without each plugin registering the pair itself.
export function jobScheduleFields() {
  const out = {};
  for (const job of registeredJobs()) {
    if (!job?.scheduleKey) continue;
    const base = String(job.scheduleKey).replace(/Hours$/, '');
    out[base + 'Cron'] = { type: 'string', allowEmpty: true };
    out[base + 'Enabled'] = { type: 'bool' };
  }
  return out;
}

// All settable fields: the core set plus any a plugin registered (e.g. a private
// source's credentials). Recomputed each call so plugins loaded after import count.
function allFields() {
  return { ...SETTING_FIELDS, ...jobScheduleFields(), ...registeredSettings() };
}

export function currentSettings() {
  const out = {};
  for (const k of Object.keys(allFields())) out[k] = config[k];
  return out;
}

// Coerce + clamp incoming values to valid ones; ignore unknown/invalid keys.
export function validateSettings(input = {}) {
  const out = {};
  for (const [k, spec] of Object.entries(allFields())) {
    if (!(k in input)) continue;
    let v = input[k];
    if (spec.type === 'int') {
      if (v === '' || v == null) continue; // leave unset (e.g. a blank port)
      v = Math.round(Number(v));
      if (!Number.isFinite(v)) continue;
      v = Math.max(spec.min, Math.min(spec.max, v));
    } else if (spec.type === 'bool') {
      v = v === true || v === 'true' || v === 'on' || v === 1 || v === '1';
    } else if (spec.type === 'enum') {
      const allowed = typeof spec.values === 'function' ? spec.values() : spec.values;
      if (!allowed.includes(v)) continue;
    } else {
      v = String(v).trim();
      if (!v && !spec.allowEmpty) continue; // allowEmpty fields can be cleared
    }
    out[k] = v;
  }
  // The ordered list and the legacy single value describe the same choice:
  // whichever arrives, keep the other in step (the list wins when both do).
  if (out.metadataSources !== undefined) {
    const ids = [];
    for (const raw of out.metadataSources.split(',')) {
      const id = raw.trim().toLowerCase();
      if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id) && !ids.includes(id)) ids.push(id);
    }
    out.metadataSources = ids.join(',');
    const known = metadataSourceIds();
    out.metadataSource = ids.find((id) => known.includes(id)) || 'hosted';
  } else if (out.metadataSource !== undefined) {
    out.metadataSources = out.metadataSource;
  }
  return out;
}

export function applySettings(input) {
  Object.assign(config, validateSettings(input));
  return currentSettings();
}

export function loadSettings() {
  let raw = null, saved = {};
  try { raw = fs.readFileSync(FILE, 'utf8'); } catch { /* first run: no file yet */ }
  if (raw != null) {
    try { saved = JSON.parse(raw) || {}; applySettings(saved); } catch (e) {
      // Unreadable (a hand-edit typo, a torn write from an older version).
      // Starting on defaults is the only way to boot, and the next save will
      // replace the file — so keep the original beside it first and say so.
      const keep = `${FILE}.unreadable-${Date.now()}`;
      try { fs.copyFileSync(FILE, keep); } catch { /* read-only data dir */ }
      console.error(`settings.json could not be read (${e?.message || e}); starting on defaults. The original is saved as ${keep}.`);
    }
  }
  // The 'Library folder' setting was folded into 'Root folders'. Seed it from
  // the old value so existing libraries keep organizing correctly; one that was
  // emptied since stays empty.
  if (!config.rootFolders && config.libraryDir && !Object.hasOwn(saved, 'rootFolders')) config.rootFolders = config.libraryDir;
  // Schedules moved from every-N-hours cadences to cron patterns + an enabled
  // toggle. Convert any configured legacy cadence once (best effort): the hours
  // value becomes the pattern and the task comes over enabled.
  const LEGACY_CRON = {
    releaseCheckHours: ['releaseCheckCron', 'releaseCheckEnabled'],
    updatesCheckHours: ['updatesCheckCron', 'updatesCheckEnabled'],
    cvMatchHours: ['cvMatchCron', 'cvMatchEnabled'],
    crawlHours: ['crawlCron', 'crawlEnabled'],
    zeroDayCheckHours: ['zeroDayCron', 'zeroDayEnabled'],
  };
  for (const [hoursKey, [cronKey, enabledKey]] of Object.entries(LEGACY_CRON)) {
    if (Number(config[hoursKey]) > 0) {
      config[cronKey] = hoursToCron(config[hoursKey]);
      config[enabledKey] = true;
    }
    config[hoursKey] = 0; // consumed — cron + enabled are the source of truth now
  }
  // Enrichment became the only source of characters, teams and story arcs, and
  // those go into ComicInfo.xml — so an install left on the old default was
  // writing files missing fields every other reader expects. Settings are
  // persisted with every key, so flipping the default alone would have reached
  // nobody who had ever saved settings. Turn it on once, remember that we did,
  // and never touch it again: anyone who switches it back off stays off.
  if (!config.cvEnrichDefaultApplied) {
    config.cvEnrich = true;
    config.cvEnrichDefaultApplied = true;
    try { saveSettings({ cvEnrich: true, cvEnrichDefaultApplied: true }); } catch { /* read-only config dir */ }
  }
  // FlareSolverr moved from a per-source setting to one shared setting. Seed
  // it from whatever a source already had, so an existing install keeps
  // working without anyone retyping it.
  if (!config.flaresolverrUrl) {
    const prior = Object.keys(config).find((k) => /FlaresolverrUrl$/.test(k) && k !== 'flaresolverrUrl' && config[k]);
    if (prior) {
      config.flaresolverrUrl = config[prior];
      // Write just this one key back, so the shared field shows the address
      // instead of looking unset. Everything else on disk is left alone.
      try {
        const onDisk = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        if (!onDisk.flaresolverrUrl) writeSettingsFile({ ...onDisk, flaresolverrUrl: config.flaresolverrUrl });
      } catch { /* first run, or a read-only data dir: memory is enough */ }
    }
  }
  // The download client used to be a single URL; it's now host + port (+ ssl).
  // Migrate any old value so the fields populate and downstream keeps working.
  if (config.nzbClientUrl && !config.nzbClientHost) {
    try {
      const u = new URL(config.nzbClientUrl);
      config.nzbClientHost = u.hostname;
      config.nzbClientPort = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
      config.nzbClientSsl = u.protocol === 'https:';
    } catch { /* leave as-is */ }
  }
  return currentSettings();
}

export function saveSettings(input) {
  applySettings(input);
  // Preserve keys we don't currently recognize. A plugin's setting keys are only
  // "known" (registered) while that plugin is loaded; if it is disabled, mid-
  // update via the catalog, or failed to load, its keys are absent from
  // currentSettings(). Writing just currentSettings() would then drop them —
  // permanently wiping that plugin's saved config from disk. Merge over whatever
  // is already on disk so an unloaded plugin's settings survive until it's back.
  let onDisk = {};
  try { onDisk = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* first run: nothing to preserve */ }
  writeSettingsFile({ ...onDisk, ...currentSettings() });
  return currentSettings();
}
