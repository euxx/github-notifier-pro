import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/config/config.js", () => ({ CLIENT_ID: "test-client-id" }));

let data;
let github;

beforeEach(async () => {
  vi.resetModules();
  data = {};
  vi.stubGlobal("chrome", {
    storage: {
      session: {
        get: async () => structuredClone(data),
        set: async (entry) => Object.assign(data, structuredClone(entry)),
      },
    },
  });
  vi.stubGlobal("fetch", vi.fn());
  github = (await import("../src/lib/github-api.js")).default;
  github.token = "test-private-token";
});

afterEach(() => vi.unstubAllGlobals());

async function send(id, status) {
  const response = new Response(status === 401 ? "private-body" : null, {
    status,
    headers: { "x-github-request-id": `request-${status}` },
  });
  fetch.mockResolvedValueOnce(response);
  if (status === 401) await expect(github.markAsDone(id)).rejects.toThrow("401");
  else await expect(github.markAsDone(id)).resolves.toBe(true);
}

it("pairs concurrent and repeated 401s with the next response for each notification", async () => {
  await Promise.all([send("123", 401), send("456", 401)]);
  await send("789", 204);
  await send("123", 401);
  await Promise.all([send("456", 204), send("123", 204)]);
  await vi.waitFor(() =>
    expect(data.doneEvents).toMatchObject([
      { threadId: "123", status: 401, next: { status: 401 } },
      {
        threadId: "456",
        status: 401,
        attempt: 1,
        next: { threadId: "456", status: 204, requestId: "request-204", sameSession: true },
      },
      { threadId: "123", status: 401, next: { threadId: "123", status: 204 } },
    ]),
  );
  expect(JSON.stringify(data)).not.toContain(github.token);
  expect(JSON.stringify(data)).not.toContain("private-body");
});

it("ignores an in-flight request when pairing a 401 with a later attempt", async () => {
  const pending = Promise.withResolvers();
  fetch.mockReturnValueOnce(pending.promise);
  const earlier = github.markAsDone("123");
  await send("123", 401);
  pending.resolve(new Response(null, { status: 204 }));
  await earlier;
  await send("123", 204);
  await vi.waitFor(() => expect(data.doneEvents?.[0].next).toBeDefined());
  expect(data.doneEvents[0].next.requestId).toBe("request-204");
});

it("keeps the original HTTP result and attempt count if diagnostic storage fails", async () => {
  chrome.storage.session.get = () => {
    throw new Error("Storage unavailable");
  };
  await send("123", 401);
  await send("123", 204);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("lets Done complete while a diagnostic write is pending", async () => {
  const pending = Promise.withResolvers();
  const write = vi.spyOn(chrome.storage.session, "set").mockReturnValueOnce(pending.promise);
  try {
    await send("123", 401);
    await send("123", 204);
    expect(write).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    pending.resolve();
  }
  await vi.waitFor(() => expect(data.doneEvents?.[0].next.status).toBe(204));
});

it("distinguishes account changes from worker restarts", async () => {
  const { resetDoneSession } = await import("../src/lib/done-diagnostics.js");
  await send("123", 401);
  resetDoneSession();
  await send("123", 204);
  await send("456", 401);
  await vi.waitFor(() => expect(data.doneEvents).toHaveLength(2));
  vi.resetModules();
  github = (await import("../src/lib/github-api.js")).default;
  github.token = "test-private-token";
  await send("456", 204);
  await vi.waitFor(() =>
    expect(data.doneEvents).toMatchObject([
      { next: { sameSession: false } },
      { next: { sameSession: null } },
    ]),
  );
});

it("retains only the latest 20 failures in order", async () => {
  const { recordDoneEvent } = await import("../src/lib/done-diagnostics.js");
  await Promise.all(
    Array.from({ length: 25 }, (_, index) =>
      recordDoneEvent("request.failed", { threadId: String(index), reason: "timeout" }),
    ),
  );
  expect(data.doneEvents.map((entry) => entry.threadId)).toEqual(
    Array.from({ length: 20 }, (_, index) => String(index + 5)),
  );
});
