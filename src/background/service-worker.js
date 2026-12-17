/**
 * Background Service Worker for GitHub Notifier
 */

import github from "../lib/github-api.js";
import { recordDoneEvent, resetDoneSession } from "../lib/done-diagnostics.js";
import * as storage from "../lib/storage.js";
import { action, alarms, runtime, tabs, notifications } from "../lib/chrome-api.js";
import {
  ALARM_NAME,
  MIN_POLL_INTERVAL_SECONDS,
  MAX_POLL_INTERVAL_SECONDS,
  MESSAGE_TYPES,
  CONCURRENCY,
} from "../lib/constants.js";
import { classifyError } from "../lib/http.js";
import { addNotificationReferrer, buildNotificationUrl } from "../lib/url-builder.js";
import { ensureAvatarsCached, setActive as setAvatarCacheActive } from "../lib/avatar-cache.js";
import {
  applyRulesWithStats,
  isVisible,
  validateRulesStrict,
  sanitizeRules,
} from "../lib/filter-rules.js";
import { createSyncEngine } from "./sync-engine.js";
import { createNotificationFetcher } from "./notification-fetcher.js";
import {
  NOTIFICATION_ID_PREFIX,
  AGGREGATED_NOTIFICATION_ID,
  GITHUB_NOTIFICATIONS_URL,
  safeClearNotification,
} from "./desktop-notifications.js";

/**
 * Badge background colors for different states
 */
const BADGE_COLORS = {
  UNAUTHENTICATED: "#6B7280", // Gray - not logged in
  NORMAL: "#2563EB", // Blue - has notifications
  RATE_LIMITED: "#f59e0b", // Orange - rate limit error
  TIMEOUT: "#ef4444", // Red - timeout error
};

/**
 * Update badge with notification count
 * @param {number|null} count - Number of notifications (null if not authenticated)
 * @param {boolean} hasMore - Whether there are more notifications beyond this count
 */
async function updateBadge(count, hasMore = false) {
  if (count === null) {
    await action.setBadgeText({ text: "?" });
    await action.setBadgeBackgroundColor({ color: BADGE_COLORS.UNAUTHENTICATED });
  } else if (count === 0) {
    await action.setBadgeText({ text: "" });
  } else {
    const badgeText = hasMore ? `${count}+` : count.toString();
    await action.setBadgeText({ text: badgeText });
    await action.setBadgeBackgroundColor({ color: BADGE_COLORS.NORMAL });
  }
}

// Notification fetcher owns the GitHub-pull pipeline: fetch version, hasMore
// pagination flag, author cache, comment URL cache (with session-storage
// persistence), and the priority/background detail fetch logic. updateBadge
// is injected so the fetcher doesn't need to import the chrome.action API.
// onPollIntervalChanged is injected so the alarm registration owned by this
// file gets updated the moment a new server-driven X-Poll-Interval lands —
// before any storage write — so a later setNotifications failure can't
// silently lose the signal.
const fetcher = createNotificationFetcher({
  github,
  storage,
  onBadgeUpdate: updateBadge,
  async onPollIntervalChanged(minutes) {
    await alarms.clear(ALARM_NAME);
    await alarms.create(ALARM_NAME, {
      delayInMinutes: minutes,
      periodInMinutes: minutes,
    });
  },
});

// Sync engine handles filter rule push/pull state machine. The host (this
// file) injects an onFilterReplaced hook so the side effects of accepting a
// remote filter — re-annotate stored notifications, refresh the badge, and
// force the next poll to be unconditional — stay in the worker's domain.
const syncEngine = createSyncEngine({
  github,
  storage,
  async onFilterReplaced(valid) {
    const current = await storage.getNotifications();
    const { notifications: reannotated, stats } = applyRulesWithStats(current, valid);
    await storage.setNotifications(reannotated);
    await storage.setNotificationFilterStats(stats);
    await updateBadge(reannotated.filter(isVisible).length, fetcher.getHasMore());
    github.lastModified = null;
    checkNotifications().catch(() => {});
  },
});

/**
 * Guard against concurrent initialize() calls.
 * The module top-level call, onStartup, and onInstalled can all fire
 * close together when the service worker first loads.
 */
let initializePromise = null;
let tokenRestorePromise = null;

async function initialize() {
  if (initializePromise) {
    console.log("initialize() already running, skipping duplicate call");
    return initializePromise;
  }

  initializePromise = doInitialize();
  try {
    return await initializePromise;
  } finally {
    initializePromise = null;
  }
}

async function doInitialize() {
  console.log("initialize() starting");
  const generation = authGeneration;
  tokenRestorePromise = storage.getToken();
  let token;
  try {
    token = await tokenRestorePromise;
  } catch (error) {
    void recordDoneEvent("auth.restore.failed");
    throw error;
  } finally {
    tokenRestorePromise = null;
  }
  if (generation !== authGeneration) return;
  if (token) {
    github.token = token;
    void restoreUserInfo(token, authGeneration);
    setAvatarCacheActive(true);
    const username = await storage.getUsername();
    if (username) {
      github.username = username;
    }

    await fetcher.initializeAuthorCache();
    // Restore comment URL cache from session storage (survives MV3 worker
    // recycling). No-op on Firefox or when session storage has no saved data.
    await fetcher.restoreCommentCache();

    // Warm the avatar data-URL cache for the signed-in user and any
    // notification authors already on disk. Fire-and-forget; the cache
    // module skips entries that are still TTL-fresh. Covers the case
    // where notifications survived a SW restart but the avatar cache
    // was evicted/cleared — runFetch only warms when detail fetches
    // run, so steady state with no updated_at changes would otherwise
    // leave authors uncached.
    Promise.all([storage.getUserInfo(), storage.getNotifications()])
      .then(([userInfo, notifs]) => {
        const people = [];
        if (userInfo) people.push({ login: userInfo.login, avatar_url: userInfo.avatar_url });
        for (const n of notifs || []) {
          if (n?.author) people.push(n.author);
        }
        return ensureAvatarsCached(people);
      })
      .catch((err) => {
        console.warn("Avatar cache warmup failed", err);
      });

    await startPolling();
    await checkNotifications();
  } else {
    setAvatarCacheActive(false);
    fetcher.resetHasMore();
    await updateBadge(null);
  }
}

/**
 * Drive a fetch through the fetcher and surface error feedback.
 * Server-driven X-Poll-Interval changes update the alarm via the
 * onPollIntervalChanged hook injected at fetcher construction.
 */
async function checkNotifications() {
  try {
    await fetcher.runFetch();
  } catch (error) {
    console.error("Failed to check notifications:", error);
    const errorType = classifyError(error);
    if (errorType === "rate-limited") {
      const rateLimitInfo = github.getRateLimitInfo();
      await action.setBadgeText({ text: "⏱" });
      await action.setBadgeBackgroundColor({ color: BADGE_COLORS.RATE_LIMITED });
      await action.setTitle({
        title: `Rate limited. Resets ${rateLimitInfo.resetIn || "soon"}`,
      });
    } else if (errorType === "timeout") {
      await action.setBadgeText({ text: "⏱" });
      await action.setBadgeBackgroundColor({ color: BADGE_COLORS.TIMEOUT });
      await action.setTitle({ title: "Request timeout - will retry" });
    } else if (errorType === "offline") {
      await action.setTitle({ title: "Offline - showing cached data" });
    } else {
      console.error("Unexpected error:", error);
      await action.setTitle({ title: `Error: ${error.message}` });
    }
  }
}

/**
 * Calculate clamped poll interval from GitHub API response
 * Clamps between MIN_POLL_INTERVAL_SECONDS (60s/1min) and MAX_POLL_INTERVAL_SECONDS (600s/10min)
 */
function getClampedPollInterval() {
  const pollIntervalSeconds = Math.min(
    Math.max(github.pollInterval || 0, MIN_POLL_INTERVAL_SECONDS),
    MAX_POLL_INTERVAL_SECONDS,
  );
  const pollIntervalMinutes = Math.ceil(pollIntervalSeconds / 60);
  return { seconds: pollIntervalSeconds, minutes: pollIntervalMinutes };
}

async function startPolling() {
  const { minutes: pollIntervalMinutes } = getClampedPollInterval();
  await alarms.create(ALARM_NAME, {
    delayInMinutes: pollIntervalMinutes,
    periodInMinutes: pollIntervalMinutes,
  });
}

async function stopPolling() {
  await alarms.clear(ALARM_NAME);
}

alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    await checkNotifications();
  }
});

runtime.onMessage.addListener((message, sender, sendResponse) => {
  const generation = authGeneration;
  const respond = (result) => {
    if (
      result?.error &&
      doneActions.has(message?.action) &&
      (generation !== authGeneration || !github.token)
    ) {
      void recordDoneEvent("action.failed", {
        action: message.action,
        reason: generation !== authGeneration ? "session-changed" : "missing-token",
      });
    }
    sendResponse(result);
  };
  handleMessage(message)
    .then(respond)
    .catch((error) => {
      console.error("Message handling error:", error);
      respond({ error: error.message });
    });
  return true;
});

const doneActions = new Set([
  MESSAGE_TYPES.MARK_AS_DONE,
  MESSAGE_TYPES.MARK_REPO_AS_DONE,
  MESSAGE_TYPES.MARK_ALL_AS_DONE,
]);

const notificationActions = new Set([
  ...doneActions,
  MESSAGE_TYPES.OPEN_NOTIFICATION,
  MESSAGE_TYPES.OPEN_LATEST_COMMENT,
  MESSAGE_TYPES.MARK_AS_READ,
  MESSAGE_TYPES.MARK_REPO_AS_READ,
  MESSAGE_TYPES.MARK_ALL_AS_READ,
]);

// A notification action can wake the worker before its saved token is in memory.
async function waitForTokenRestore() {
  const generation = authGeneration;
  await tokenRestorePromise;
  if (generation !== authGeneration) throw new Error("Authentication changed. Please try again.");
}

async function handleMessage(message) {
  if (!message || typeof message !== "object") {
    throw new Error("Invalid message");
  }

  if (tokenRestorePromise && notificationActions.has(message.action)) await waitForTokenRestore();
  switch (message.action) {
    case MESSAGE_TYPES.LOGIN:
      return await handleLogin(message.authMethod, message.token);

    case MESSAGE_TYPES.LOGOUT:
      return await handleLogout();

    case MESSAGE_TYPES.GET_STATE:
      return await getState();

    case MESSAGE_TYPES.GET_RATE_LIMIT:
      return { rateLimit: github.getRateLimitInfo() };

    case MESSAGE_TYPES.OPEN_NOTIFICATION:
      return await openNotification(message.notificationId);

    case MESSAGE_TYPES.OPEN_LATEST_COMMENT:
      return await openNotification(message.notificationId, true);

    case MESSAGE_TYPES.MARK_AS_READ:
    case MESSAGE_TYPES.MARK_AS_DONE:
      return await markNotification(message.notificationId, message.action);

    case MESSAGE_TYPES.MARK_ALL_AS_DONE:
      return await markAllAsDone();

    case MESSAGE_TYPES.MARK_ALL_AS_READ:
      return await markAllAsRead();

    case MESSAGE_TYPES.MARK_REPO_AS_DONE:
      return await markRepoAsDone(message.owner, message.repo);

    case MESSAGE_TYPES.MARK_REPO_AS_READ:
      return await markRepoAsRead(message.owner, message.repo);

    case MESSAGE_TYPES.REFRESH:
      github.lastModified = null;
      await checkNotifications();
      // Reset alarm timer so the countdown shows the full period.
      if (github.isAuthenticated) {
        const { minutes: pollIntervalMinutes } = getClampedPollInterval();
        await alarms.clear(ALARM_NAME);
        await alarms.create(ALARM_NAME, {
          delayInMinutes: pollIntervalMinutes,
          periodInMinutes: pollIntervalMinutes,
        });
      }
      return { success: true };

    case MESSAGE_TYPES.GET_NOTIFICATION_FILTER:
      return { filter: await storage.getNotificationFilter() };

    case MESSAGE_TYPES.SET_NOTIFICATION_FILTER: {
      const filter = message.filter;
      validateRulesStrict(filter);
      await storage.setNotificationFilter(filter);
      // Clear stale stats — they are indexed parallel to the old rules array
      // and would be semantically wrong after any rule change. Fresh stats
      // are written below.
      await storage.setNotificationFilterStats([]);
      const current = await storage.getNotifications();
      const { notifications: reannotated, stats: freshStats } = applyRulesWithStats(
        current,
        filter,
      );
      await storage.setNotifications(reannotated);
      await storage.setNotificationFilterStats(freshStats);
      const visibleCount = reannotated.filter(isVisible).length;
      await updateBadge(visibleCount, fetcher.getHasMore());
      syncEngine.pushIfEnabled();
      return { success: true };
    }

    case MESSAGE_TYPES.SYNC_GET_STATE: {
      const enabled = await storage.getSyncEnabled();
      const gistId = await storage.getSyncGistId();
      let lastPush = await storage.getSyncLastPush();
      if (!lastPush && gistId) {
        const meta = await github.getFilterGistMeta(gistId);
        if (meta) {
          lastPush = meta.updated_at;
          await storage.setSyncLastPush(lastPush);
        }
      }
      return { enabled, gistId, lastPush };
    }

    case MESSAGE_TYPES.SYNC_ENABLE: {
      let gistId = await storage.getSyncGistId();
      let isNew = false;
      let pushTimestamp = null;
      if (!gistId) {
        const found = await github.findFilterGist();
        if (found) {
          gistId = found.id;
          pushTimestamp = found.updatedAt;
        }
      }
      if (!gistId) {
        const filter = await storage.getNotificationFilter();
        try {
          const created = await github.createFilterGist(filter);
          gistId = created.id;
          pushTimestamp = created.updatedAt;
          isNew = true;
        } catch (err) {
          if (err.code === "missing_scope") {
            return { success: false, error: "missing_scope" };
          }
          throw err;
        }
      }
      if (!isNew) {
        const pullResult = await syncEngine.applyRemoteRules(gistId);
        if (!pullResult.success) {
          if (pullResult.error === "conflict") {
            await storage.setSyncGistId(gistId);
            await storage.setSyncEnabled(true);
          }
          return { ...pullResult, gistId };
        }
        if (pullResult.pushNeeded) {
          await storage.setSyncGistId(gistId);
          await storage.setSyncEnabled(true);
          const pushResult = await syncEngine.push({ afterPull: true });
          if (!pushResult.success) return { ...pushResult, gistId };
          return { success: true, gistId };
        }
        pushTimestamp = pullResult.lastPush || null;
      }
      await storage.setSyncGistId(gistId);
      await storage.setSyncEnabled(true);
      const filter = await storage.getNotificationFilter();
      await storage.setSyncLastPushedFilter(filter);
      await storage.setSyncLastPush(pushTimestamp || new Date().toISOString());
      return { success: true, gistId };
    }

    case MESSAGE_TYPES.SYNC_DISABLE: {
      await storage.setSyncEnabled(false);
      return { success: true };
    }

    case MESSAGE_TYPES.SYNC_PUSH:
      return await syncEngine.push();

    case MESSAGE_TYPES.SYNC_PULL: {
      const enabled = await storage.getSyncEnabled();
      if (!enabled) return { success: false, error: "sync_disabled" };
      const gistId = await storage.getSyncGistId();
      if (!gistId) return { success: false, error: "no_gist" };
      const result = await syncEngine.applyRemoteRules(gistId);
      if (result.pushNeeded) {
        const pushResult = await syncEngine.push({ afterPull: true });
        if (!pushResult.success) return pushResult;
      }
      return result;
    }

    case MESSAGE_TYPES.SYNC_RESOLVE_CONFLICT: {
      const { choice } = message;
      const gistId = await storage.getSyncGistId();
      if (!gistId) return { success: false, error: "no_gist" };
      if (choice === "local") {
        const filter = await storage.getNotificationFilter();
        const updateResult = await github.updateFilterGist(gistId, filter);
        if (!updateResult) {
          await storage.setSyncGistId(null);
          await storage.setSyncEnabled(false);
          return { success: false, error: "gist_not_found" };
        }
        await storage.setSyncLastPush(updateResult.updatedAt || new Date().toISOString());
        await storage.setSyncLastPushedFilter(filter);
        return { success: true, filter };
      }
      if (choice === "remote") {
        const result = await github.getFilterGist(gistId);
        if (!result) return { success: false, error: "gist_not_found" };
        const valid = sanitizeRules(result.rules);
        await syncEngine.acceptRemoteFilter(valid, result.updatedAt || new Date().toISOString());
        return { success: true, filter: valid };
      }
      return { success: false, error: "invalid_choice" };
    }

    default:
      throw new Error(`Unknown action: ${message.action}`);
  }
}

let authGeneration = 0;

async function handleLogin(authMethod = "oauth", token = null) {
  authGeneration++;
  resetDoneSession();
  try {
    if (!token) {
      throw new Error("Token is required");
    }

    await notificationMutationQueue;
    github.token = token;
    await github.fetchUsername();

    await storage.setToken(github.token);
    await storage.setUsername(github.username);
    await storage.setUserInfo(github.userInfo);
    await storage.setAuthMethod(authMethod);

    setAvatarCacheActive(true);
    // Warm the avatar data-URL cache so the popup never has to refetch the
    // image — Brave's Shields bypass HTTP caching for cross-origin requests
    // and would otherwise reload the avatar on every popup open.
    ensureAvatarsCached([
      { login: github.userInfo?.login, avatar_url: github.userInfo?.avatar_url },
    ]).catch((err) => {
      console.warn("Avatar cache warmup failed", err);
    });

    await startPolling();
    await checkNotifications();

    return { success: true, username: github.username };
  } catch (error) {
    // Clear in-memory token so isAuthenticated is false on subsequent getState()
    github.token = null;
    github.username = null;
    return { success: false, error: error.message };
  }
}

async function handleLogout() {
  authGeneration++;
  resetDoneSession();
  // Gate the avatar cache BEFORE clearing storage. clearAuthData() bypasses
  // the avatar-cache writeQueue, so a later ensureAvatarsCached() — queued
  // from an in-flight runFetch — would otherwise repopulate the cache with
  // the previous user's avatars after the wipe.
  setAvatarCacheActive(false);
  github.logout();
  await notificationMutationQueue;
  fetcher.resetHasMore();
  await fetcher.clearCommentCache();
  await stopPolling();
  await storage.clearAuthData();
  await storage.setSyncEnabled(false);
  await storage.setSyncGistId(null);
  await storage.setSyncLastPush(null);
  await storage.setSyncLastPushedFilter(null);
  await updateBadge(null);
  return { success: true };
}

async function getState() {
  const notifs = await storage.getNotifications();

  let username = github.username;
  if (!username && github.isAuthenticated) {
    username = await storage.getUsername();
    if (username) {
      github.username = username;
    }
  }

  return {
    isAuthenticated: github.isAuthenticated,
    username,
    notifications: notifs,
  };
}

async function restoreUserInfo(token, generation) {
  const isCurrent = () => github.token === token && authGeneration === generation;
  try {
    const userInfo = await storage.getUserInfo();
    if (!isCurrent()) return;
    github.userInfo = userInfo;
    if (userInfo?.id) return;

    // Upgrade old profiles in the background without delaying navigation or polling.
    await github.fetchUsername();
    // Logout waits for queued writes before clearing authentication storage.
    const mutation = notificationMutationQueue.then(async () => {
      if (isCurrent() && github.userInfo?.id) await storage.setUserInfo(github.userInfo);
    });
    notificationMutationQueue = mutation.catch(() => {});
    await mutation;
  } catch (error) {
    console.warn("Failed to load notification referrer user", error);
  }
}

async function openNotificationTab(
  notification,
  isCurrent,
  url = buildNotificationUrl(notification),
) {
  let userInfo;
  try {
    userInfo = await storage.getUserInfo();
  } catch (error) {
    console.warn("Failed to load notification referrer user", error);
  }
  if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
  url = addNotificationReferrer(url, notification.id, userInfo?.id);
  await tabs.create({ url });
  if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
  return url;
}

async function openNotification(notificationId, latestComment = false) {
  const generation = authGeneration;
  const token = github.token;
  const isCurrent = () => authGeneration === generation && github.token === token;
  const notifs = await storage.getNotifications();
  const notification = notifs.find((n) => n.id === notificationId);
  if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
  if (!notification) {
    throw new Error("Notification not found");
  }

  let latestCommentUrl;
  if (latestComment) {
    latestCommentUrl = fetcher.getCommentUrl(notificationId, notification.updated_at);
    if (!latestCommentUrl) latestCommentUrl = await github.getLatestCommentUrl(notification);
  }
  const url = await openNotificationTab(notification, isCurrent, latestCommentUrl ?? undefined);
  if (isCurrent()) void markNotification(notificationId);
  return { success: true, url };
}

// Serialize local removals so concurrent API completions cannot overwrite each other.
let notificationMutationQueue = Promise.resolve();

function removeStoredNotifications(predicate, { all = false, isCurrent = () => true } = {}) {
  const mutation = notificationMutationQueue.then(async () => {
    if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
    fetcher.bumpVersion();
    if (all) fetcher.resetHasMore();

    const current = await storage.getNotifications();
    if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
    const removed = current.filter(predicate);
    const removedIds = new Set(removed.map((n) => n.id));
    const updated = current.filter((n) => !removedIds.has(n.id));
    await storage.setNotifications(updated);
    if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
    await updateBadge(updated.filter(isVisible).length, fetcher.getHasMore());
    if (all) {
      await storage.setNotificationFilterStats([]);
      await fetcher.clearCommentCache();
    } else {
      await recalcFilterStats(updated);
      await fetcher.evictCommentEntries([...removedIds]);
    }
    return { updated, removed };
  });
  // A failed commit must not prevent later notifications from being processed.
  notificationMutationQueue = mutation.catch(() => {});
  return mutation;
}

let notificationMutationSession = null;

function getNotificationMutationSession() {
  if (notificationMutationSession?.generation !== authGeneration) {
    notificationMutationSession = { generation: authGeneration, active: 0, allDone: null };
  }
  return notificationMutationSession;
}

function mutationConflict() {
  return { success: false, error: "Another notification action is in progress. Please try again." };
}

async function runNotificationMutation(operation) {
  const session = getNotificationMutationSession();
  if (session.allDone) return mutationConflict();
  session.active++;
  try {
    return await operation();
  } finally {
    session.active--;
  }
}

function markNotification(notificationId, action = MESSAGE_TYPES.MARK_AS_READ) {
  const generation = authGeneration;
  const token = github.token;
  const isCurrent = () => authGeneration === generation && github.token === token;
  return runNotificationMutation(async () => {
    const isDone = action === MESSAGE_TYPES.MARK_AS_DONE;
    try {
      if (isDone) {
        const notification = (await storage.getNotifications()).find(
          (n) => n.id === notificationId,
        );
        if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
        if (!notification) return { success: false, error: "Notification not found" };
        await github.markAsDone(notificationId, isCurrent);
      } else {
        await github.markAsRead(notificationId);
      }
      if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
      if (isDone) {
        github.lastModified = null;
        github.lastModifiedAt = null;
      }
      await removeStoredNotifications((n) => n.id === notificationId, { isCurrent });
      return { success: true };
    } catch (error) {
      console.error(`Failed to mark as ${isDone ? "done" : "read"}:`, error);
      return { success: false, error: error.message };
    }
  });
}

async function recalcFilterStats(notifs) {
  const rules = await storage.getNotificationFilter();
  if (rules.length === 0) {
    await storage.setNotificationFilterStats([]);
    return;
  }
  const { stats } = applyRulesWithStats(notifs, rules);
  await storage.setNotificationFilterStats(stats);
}

function markAllAsRead() {
  return runNotificationMutation(async () => {
    try {
      await github.markAllAsRead();
      await removeStoredNotifications(() => true, { all: true });
      return { success: true };
    } catch (error) {
      console.error("Failed to mark all as read:", error);
      return { success: false, error: error.message };
    }
  });
}

function markRepoAsRead(owner, repo) {
  return runNotificationMutation(async () => {
    try {
      await github.markRepoAsRead(owner, repo);
      const { updated } = await removeStoredNotifications(
        (n) => n.repository.full_name === `${owner}/${repo}`,
      );
      return { success: true, notifications: updated };
    } catch (error) {
      console.error("Failed to mark repo as read:", error);
      return { success: false, error: error.message };
    }
  });
}

// Share an in-flight repository operation to avoid duplicate DELETE requests.
const repoDoneOperations = new Map();

function markRepoAsDone(owner, repo) {
  const key = `${authGeneration}:${owner}/${repo}`;
  if (repoDoneOperations.has(key)) return repoDoneOperations.get(key);
  const operation = runNotificationMutation(async () => {
    if (!owner || !repo) return { success: false, error: "Repository is required" };
    return await completeLoadedNotifications((n) => n.repository?.full_name === `${owner}/${repo}`);
  }).finally(() => {
    repoDoneOperations.delete(key);
  });
  repoDoneOperations.set(key, operation);
  return operation;
}

function markAllAsDone() {
  const session = getNotificationMutationSession();
  if (session.allDone) return session.allDone;
  if (session.active) return Promise.resolve(mutationConflict());
  const operation = completeLoadedNotifications(() => true).finally(() => {
    session.allDone = null;
  });
  session.allDone = operation;
  return operation;
}

async function completeLoadedNotifications(matches) {
  const token = github.token;
  const generation = authGeneration;
  const isCurrent = () => !!token && github.token === token && authGeneration === generation;
  let completedCount = 0;
  let ids = [];
  let error;
  try {
    if (!isCurrent()) throw new Error("Not authenticated");
    const loaded = await storage.getNotifications();
    ids = [...new Set(loaded.filter((n) => matches(n) && n.unread !== false).map((n) => n.id))];
    if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
    for (let offset = 0; offset < ids.length; offset += CONCURRENCY.BACKGROUND) {
      if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
      const batch = ids.slice(offset, offset + CONCURRENCY.BACKGROUND);
      const results = await Promise.allSettled(batch.map((id) => github.markAsDone(id, isCurrent)));
      const batchCompleted = [];
      let stop = false;
      results.forEach((result, index) => {
        if (result.status === "fulfilled") {
          batchCompleted.push(batch[index]);
        } else {
          error ||= result.reason?.message || "Failed to mark notifications as done";
          const status = result.reason?.response?.status;
          if ([401, 403, 429].includes(status)) stop = true;
        }
      });
      completedCount += batchCompleted.length;
      if (!isCurrent()) throw new Error("Authentication changed. Please try again.");
      if (batchCompleted.length) {
        github.lastModified = null;
        github.lastModifiedAt = null;
        const completed = new Set(batchCompleted);
        await removeStoredNotifications((n) => completed.has(n.id), { isCurrent });
      }
      if (stop) break;
    }
  } catch (cause) {
    error = cause.message;
  }
  let notifications = [];
  if (isCurrent()) {
    try {
      notifications = await storage.getNotifications();
    } catch (cause) {
      error ||= cause.message;
    }
  }
  if (!isCurrent() && token) {
    notifications = [];
    error = "Authentication changed. Please try again.";
  }
  return {
    success: !error && completedCount === ids.length,
    notifications,
    completedCount,
    totalCount: ids.length,
    failedCount: ids.length - completedCount,
    ...(error ? { error } : {}),
  };
}

/**
 * Handle desktop notification click.
 * Aggregated rollup → open GitHub notifications page.
 * Individual notification → open its URL, mark as read, evict from caches.
 */
notifications.onClicked.addListener(async (notificationId) => {
  try {
    if (notificationId === AGGREGATED_NOTIFICATION_ID) {
      await safeClearNotification(notificationId);
      await tabs.create({ url: GITHUB_NOTIFICATIONS_URL });
      return;
    }

    if (!notificationId.startsWith(NOTIFICATION_ID_PREFIX)) {
      console.error("Invalid notification ID format:", notificationId);
      return;
    }
    const githubNotifId = notificationId.slice(NOTIFICATION_ID_PREFIX.length);
    if (tokenRestorePromise) await waitForTokenRestore();
    const generation = authGeneration;
    const token = github.token;
    const isCurrent = () => authGeneration === generation && github.token === token;

    const notification = (await storage.getNotifications()).find((n) => n.id === githubNotifId);
    if (!isCurrent()) return;
    await safeClearNotification(notificationId);
    if (notification) {
      await openNotificationTab(notification, isCurrent);
      await runNotificationMutation(async () => {
        await removeStoredNotifications((n) => n.id === githubNotifId, { isCurrent });
        if (!isCurrent()) return;
        await github.markAsRead(githubNotifId);
      });
    }
  } catch (error) {
    console.error("Failed to handle notification click:", error);
  }
});

initialize();
runtime.onStartup.addListener(initialize);
runtime.onInstalled.addListener(initialize);

// Test-only access to the fetcher's comment URL cache so the
// OPEN_LATEST_COMMENT integration tests can pre-seed entries that the
// handler is expected to read through fetcher.getCommentUrl().
export const latestCommentUrlCache = fetcher._commentCache;
