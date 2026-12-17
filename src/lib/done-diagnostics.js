// Only the background worker writes this bounded session log.
const limit = 20;
let events;
let writes = Promise.resolve();

// Keep session identity out of storage. After a worker restart the comparison is unknown.
let session = {};
let requestCount = 0;
const failureContexts = new WeakMap();

export function resetDoneSession() {
  session = {};
}

export function recordDoneEvent(event, details, request) {
  const time = new Date().toISOString();
  // Snapshot before queueing the write so requests already in flight cannot count as retries.
  const lastStarted = requestCount;
  writes = writes
    .then(async () => {
      const storage = (globalThis.browser ?? globalThis.chrome)?.storage?.session;
      if (!storage) return;
      events ??= (await storage.get("doneEvents")).doneEvents ?? [];
      const entry = { time, event, ...details };
      if (event === "http.response") {
        let paired = false;
        for (const failure of events) {
          if (failure.threadId !== entry.threadId || failure.status !== 401 || failure.next)
            continue;
          const previous = failureContexts.get(failure);
          if (previous && request.number <= previous.lastStarted) continue;
          failure.next = {
            ...entry,
            sameSession: previous ? previous.session === request.session : null,
          };
          paired = true;
        }
        if (entry.status === 204 && !paired) return;
        if (entry.status === 401) {
          failureContexts.set(entry, { session: request.session, lastStarted });
        }
      }
      if (entry.status !== 204) events = [...events.slice(1 - limit), entry];
      await storage.set({ doneEvents: events });
    })
    .catch(() => {}); // A failed write must not block the next event.
  return writes;
}

// Observe the original request independently of the API client's retry and error handling.
export function observeDoneRequest(request, { threadId, attempt }) {
  const start = Date.now();
  const context = { session, number: ++requestCount };
  const requestDetails = () => ({ threadId, attempt, elapsedMs: Date.now() - start });
  request
    .then(
      (response) =>
        recordDoneEvent(
          "http.response",
          {
            ...requestDetails(),
            status: response.status,
            requestId: response.headers.get("x-github-request-id"),
            sessionCurrentAtResponse: session === context.session,
          },
          context,
        ),
      (error) =>
        recordDoneEvent("request.failed", {
          ...requestDetails(),
          reason: error?.message === "Request timeout" ? "timeout" : "network-error",
        }),
    )
    .catch(() => {});
}
