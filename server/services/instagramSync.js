// services/instagramSync.js
//
// Creator Instagram sync + Instagram token refresh, as plain functions.
// They are started by external calls to /api/cron/sync-creators and
// /api/cron/refresh-instagram-tokens (see routes/cron.js), NOT by a timer
// inside the server: a timer inside a sleeping Render server never fires.
//
// Catch-up: a creator is "due" when connected and not synced in the last
// DUE_AFTER_HOURS (or never). A night the server missed is made up by the
// next call, and calling twice in a row does no extra work.
const axios = require('axios');
const Creator = require('../models/Creator');
const Brand = require('../models/Brand');
const { decryptToken, encryptToken, refreshToken } = require('./instagram.service');
const { calculateReelMetrics, calculateEngagementRate } = require('../controllers/instagram.controller');
const calculateQualityScore = require('../utils/calculateQualityScore');

const DUE_AFTER_HOURS = 20;
const BATCH_SIZE = 10;
const BATCH_GAP_MS = 2000;
const TOKEN_MAX_AGE_DAYS = 50;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let creatorSyncRunning = false;
let tokenRefreshRunning = false;

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// Instagram's own message when it sent one, else the plain error message
const errorText = (err) => err?.response?.data?.error?.message || err?.message || 'unknown error';

// true when the creator's saved Instagram login itself is dead (expired,
// revoked, missing). false for anything that may pass by itself (network,
// Instagram being down, rate limits), which must never disconnect anyone.
const isTokenProblem = (err) => {
  if (err?.tokenProblem) return true;
  if (err?.response?.status === 401) return true;
  const e = err?.response?.data?.error;
  return !!e && (e.code === 190 || e.code === 102);
};

const readToken = (stored) => {
  try {
    return decryptToken(stored);
  } catch {
    const e = new Error('Saved Instagram login is missing or unreadable');
    e.tokenProblem = true;
    throw e;
  }
};

const dueFilter = ({ force = false, dueHours = DUE_AFTER_HOURS } = {}) => {
  const filter = { 'instagram.isConnected': true };
  if (!force) {
    const cutoff = new Date(Date.now() - dueHours * HOUR);
    filter.$or = [{ 'instagram.lastSynced': null }, { 'instagram.lastSynced': { $lt: cutoff } }];
  }
  return filter;
};

// the same steps as the "Sync Now" button, for one creator
async function syncOneCreator(creator) {
  const accessToken = readToken(creator.instagram.accessToken);
  const igUserId = creator.instagram.userId;

  // refresh the token first, same as the manual sync path; failing is not fatal
  let freshToken = accessToken;
  try {
    const refreshRes = await axios.get('https://graph.instagram.com/refresh_access_token', {
      params: { grant_type: 'ig_refresh_token', access_token: accessToken },
    });
    freshToken = refreshRes.data.access_token || accessToken;
  } catch {
    // fall back to the existing token
  }

  const profileRes = await axios.get('https://graph.instagram.com/v21.0/me', {
    params: { fields: 'followers_count', access_token: freshToken },
  });
  const followersCount = profileRes.data.followers_count || 0;

  const metrics = await calculateReelMetrics(igUserId, freshToken);
  const engagementRate = calculateEngagementRate(metrics, followersCount);

  const updated = await Creator.findByIdAndUpdate(creator._id, {
    'instagram.accessToken': encryptToken(freshToken),
    'instagram.followersCount': followersCount,
    'instagram.avgLikes': metrics.avgLikes,
    'instagram.avgComments': metrics.avgComments,
    'instagram.avgReach': metrics.avgReach,
    'instagram.avgViews': metrics.avgViews,
    'instagram.avgSaved': metrics.avgSaved,
    'instagram.avgShares': metrics.avgShares,
    'instagram.engagementRate': engagementRate,
    'instagram.lastSynced': new Date(),
    'instagram.tokenRefreshedAt': new Date(),
    'instagram.lastSyncError': '',
    'instagram.lastSyncErrorAt': null,
  }, { new: true });

  // the numbers are already saved; a score problem must not count as a failed sync
  if (updated) {
    try {
      const newScore = await calculateQualityScore(updated);
      await Creator.findByIdAndUpdate(updated._id, { qualityScore: newScore });
    } catch (err) {
      console.error(`[SYNC] Quality score failed for creator ${creator._id}:`, err.message);
    }
  }
}

async function recordFailure(creator, err) {
  try {
    await Creator.updateOne({ _id: creator._id }, {
      'instagram.lastSyncError': isTokenProblem(err) ? 'token' : 'temporary',
      'instagram.lastSyncErrorAt': new Date(),
    });
  } catch (dbErr) {
    console.error(`[SYNC] Could not save the error for creator ${creator._id}:`, dbErr.message);
  }
}

// Sync every creator that is due. limit > 0 caps how many (stalest first);
// force ignores the "synced recently" rule.
async function runCreatorSync({ force = false, limit = 0 } = {}) {
  if (creatorSyncRunning) return { skipped: true, reason: 'already running' };
  creatorSyncRunning = true;
  const summary = { due: 0, ok: 0, failed: 0, tokenProblems: 0 };
  try {
    let query = Creator.find(dueFilter({ force }))
      .select('_id instagram.accessToken instagram.userId instagram.handle')
      .sort({ 'instagram.lastSynced': 1 });
    if (limit > 0) query = query.limit(limit);
    const creators = await query.lean();
    summary.due = creators.length;
    console.log(`[SYNC] Starting creator sync, ${creators.length} due${force ? ' (forced)' : ''}`);

    for (let i = 0; i < creators.length; i += BATCH_SIZE) {
      const batch = creators.slice(i, i + BATCH_SIZE);
      await Promise.all(batch.map(async (creator) => {
        try {
          await syncOneCreator(creator);
          summary.ok += 1;
        } catch (err) {
          summary.failed += 1;
          if (isTokenProblem(err)) summary.tokenProblems += 1;
          console.error(`[SYNC] Failed creator ${creator._id} (@${creator.instagram?.handle || '?'}):`, errorText(err));
          await recordFailure(creator, err);
        }
      }));
      if (i + BATCH_SIZE < creators.length) await sleep(BATCH_GAP_MS);
    }
    console.log('[SYNC] Creator sync complete', JSON.stringify(summary));
    return summary;
  } finally {
    creatorSyncRunning = false;
  }
}

// What a run would do right now. Nothing is changed.
async function previewCreatorSync() {
  const [connected, due, neverSynced, failing] = await Promise.all([
    Creator.countDocuments({ 'instagram.isConnected': true }),
    Creator.countDocuments(dueFilter()),
    Creator.countDocuments({ 'instagram.isConnected': true, 'instagram.lastSynced': null }),
    Creator.find({ 'instagram.isConnected': true, 'instagram.lastSyncError': { $in: ['token', 'temporary'] } })
      .select('instagram.handle instagram.lastSyncError instagram.lastSyncErrorAt instagram.lastSynced')
      .sort({ 'instagram.lastSyncErrorAt': -1 })
      .limit(50)
      .lean(),
  ]);
  return {
    connected,
    due,
    neverSynced,
    running: creatorSyncRunning,
    failing: failing.map((c) => ({
      id: c._id,
      handle: c.instagram?.handle || '',
      error: c.instagram?.lastSyncError,
      errorAt: c.instagram?.lastSyncErrorAt || null,
      lastSynced: c.instagram?.lastSynced || null,
    })),
  };
}

const tokenDueFilter = (extra) => ({
  ...extra,
  'instagram.tokenRefreshedAt': { $lt: new Date(Date.now() - TOKEN_MAX_AGE_DAYS * DAY) },
});

async function countTokensDue() {
  const [creators, brands] = await Promise.all([
    Creator.countDocuments(tokenDueFilter({ 'instagram.isConnected': true })),
    Brand.countDocuments(tokenDueFilter({ 'instagram.isVerified': true })),
  ]);
  return { creators, brands };
}

// Refresh tokens that are 50+ days old (they die at 60). Only a token that
// Instagram says is dead gets its owner disconnected; a network or Instagram
// hiccup just waits for the next call.
async function runTokenRefresh() {
  if (tokenRefreshRunning) return { skipped: true, reason: 'already running' };
  tokenRefreshRunning = true;
  const summary = { checked: 0, refreshed: 0, disconnected: 0, retryLater: 0 };
  try {
    const creators = await Creator.find(tokenDueFilter({ 'instagram.isConnected': true }))
      .select('_id instagram.accessToken').lean();
    const brands = await Brand.find(tokenDueFilter({ 'instagram.isVerified': true }))
      .select('_id instagram.accessToken').lean();
    console.log(`[TOKENS] Starting token refresh, ${creators.length} creator(s), ${brands.length} brand(s) due`);

    const jobs = [
      ...creators.map((doc) => ({ doc, Model: Creator, offField: 'instagram.isConnected', label: 'creator' })),
      ...brands.map((doc) => ({ doc, Model: Brand, offField: 'instagram.isVerified', label: 'brand' })),
    ];
    for (const { doc, Model, offField, label } of jobs) {
      summary.checked += 1;
      try {
        const oldToken = readToken(doc.instagram.accessToken);
        const newToken = await refreshToken(oldToken);
        if (!newToken) throw new Error('Instagram sent no new token');
        await Model.findByIdAndUpdate(doc._id, {
          'instagram.accessToken': encryptToken(newToken),
          'instagram.tokenRefreshedAt': new Date(),
        });
        summary.refreshed += 1;
      } catch (err) {
        if (isTokenProblem(err)) {
          await Model.findByIdAndUpdate(doc._id, { [offField]: false });
          summary.disconnected += 1;
          console.error(`[TOKENS] ${label} ${doc._id} disconnected, login is dead:`, errorText(err));
        } else {
          summary.retryLater += 1;
          console.error(`[TOKENS] ${label} ${doc._id} not refreshed, will retry next run:`, errorText(err));
        }
      }
    }
    console.log('[TOKENS] Token refresh complete', JSON.stringify(summary));
    return summary;
  } finally {
    tokenRefreshRunning = false;
  }
}

const isCreatorSyncRunning = () => creatorSyncRunning;
const isTokenRefreshRunning = () => tokenRefreshRunning;

module.exports = {
  runCreatorSync,
  previewCreatorSync,
  runTokenRefresh,
  countTokensDue,
  isCreatorSyncRunning,
  isTokenRefreshRunning,
  DUE_AFTER_HOURS,
};
