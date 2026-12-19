import { setTimeout as sleep } from "node:timers/promises";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { increment, WEEK_MS } from "./usage";

const counters = z.object({ input: z.number(), cached: z.number(), output: z.number(), tokens: z.number() });
const range = z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() })
  .refine(({ start, end }) => end > start && end - start <= 8 * 24 * 60 * 60 * 1000);
const providerFilter = z.string().min(1).nullable().default("codex");
const snapshot = z.object({
  provider: z.string(),
  resource: z.string(),
  windowId: z.string(),
  host: z.string(),
  used: z.number(),
  end: z.number(),
  observed: z.number(),
});
export const rpcContract = defineRpcContract({
  windows: {
    input: z.null(),
    output: z.object({
      providers: z.array(z.object({ id: z.string(), title: z.string() })),
      snapshots: z.array(snapshot),
      current: z.array(snapshot),
    }),
  },
  report: {
    input: z.object({ start: z.number(), end: z.number(), provider: providerFilter })
      .refine((input) => range.safeParse(input).success),
    output: z.object({
      totals: counters,
      projects: z.array(counters.extend({ id: z.string(), title: z.string() })),
      syncedAt: z.number().nullable(),
      syncErrors: z.number(),
    }),
  },
  chats: {
    input: z.object({ range, provider: providerFilter, projectId: z.string().min(1), offset: z.number().int().nonnegative() }),
    output: z.array(counters.extend({ id: z.string(), title: z.string(), provider: z.string() })),
  },
});

const resourcesSchema = z.object({ resources: z.array(z.object({
  id: z.string(),
  providerId: z.string(),
  accountKey: z.string().nullable().optional(),
  scope: z.object({ hostName: z.string().nullish() }),
})) });
const quotaSchema = z.object({
  observedAt: z.number().nullable(),
  usage: z.object({
    status: z.string(),
    windows: z.array(z.object({
      kind: z.string(), id: z.string(), usedPercent: z.number(),
      resetsAt: z.string().nullable(), model: z.string().nullable().optional(),
    })).optional(),
  }),
});
type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type Events = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>;
type UsageEvent = Extract<Events[number], { type: "thread/tokenUsage/updated" }>;
type Baseline = { seq: number; session: string; totals: UsageEvent["data"]["tokenUsage"]["total"] };
const sums = "SUM(input) AS input, SUM(cached) AS cached, SUM(output) AS output, SUM(tokens) AS tokens";

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [`
    CREATE TABLE chats (id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL);
    CREATE TABLE events (
      thread TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL,
      input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL, tokens INTEGER NOT NULL,
      PRIMARY KEY (thread, seq)
    );
    CREATE INDEX events_by_time ON events (at, thread);
    CREATE TABLE cursors (thread TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE quotas (
      account TEXT NOT NULL, resource TEXT NOT NULL, windowId TEXT NOT NULL, host TEXT NOT NULL,
      used REAL NOT NULL, end INTEGER NOT NULL, observed INTEGER NOT NULL,
      PRIMARY KEY (account, resource, windowId, end)
    );
  `, `
    ALTER TABLE chats ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex';
    ALTER TABLE quotas ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex';
  `]);
  const saveChat = db.prepare("INSERT OR REPLACE INTO chats (id, project, title, provider) VALUES (?, ?, ?, ?)");
  const saveEvent = db.prepare("INSERT OR IGNORE INTO events VALUES (@thread, @seq, @at, @input, @cached, @output, @tokens)");
  const saveCursor = db.prepare("INSERT OR REPLACE INTO cursors VALUES (?, ?)");
  const readCursor = db.prepare<[string], { state: string }>("SELECT state FROM cursors WHERE thread = ?");
  const importPage = db.transaction((thread: string, events: Events, baseline?: Baseline) => {
    for (const event of events) {
      if (event.type !== "thread/tokenUsage/updated") continue;
      const { providerThreadId, tokenUsage } = event.data;
      const usage = increment(tokenUsage.last, tokenUsage.total,
        baseline?.session === providerThreadId ? baseline.totals : undefined);
      if (usage.tokens) saveEvent.run({ thread, seq: event.seq, at: event.createdAt, ...usage });
      baseline = { seq: event.seq, session: providerThreadId, totals: tokenUsage.total };
    }
    if (baseline) saveCursor.run(thread, JSON.stringify(baseline));
    return baseline;
  });

  const scanned = new Map<string, number>();
  let syncedAt: number | null = null;
  let syncErrors = 0;
  async function importThread(thread: Thread, signal: AbortSignal) {
    const stored = readCursor.get(thread.id);
    let baseline: Baseline | undefined = stored ? JSON.parse(stored.state) : undefined;
    saveChat.run(thread.id, thread.projectId, thread.title ?? thread.titleFallback ?? thread.id, thread.providerId);
    while (!signal.aborted) {
      const events = await bb.sdk.threads.events.list({
        threadId: thread.id, afterSeq: baseline?.seq, limit: 100,
        types: ["thread/tokenUsage/updated"], signal,
      });
      if (signal.aborted) return;
      baseline = importPage(thread.id, events, baseline);
      if (events.length < 100) break;
    }
    if (!signal.aborted && thread.status !== "active") scanned.set(thread.id, thread.updatedAt);
  }

  bb.background.service("usage-import", {
    async start(signal) {
      while (!signal.aborted) {
        const threads = new Map<string, Thread>();
        syncErrors = 0;
        for (const archived of [false, true]) {
          for (let offset = 0; !signal.aborted; offset += 100) {
            const page = await bb.sdk.threads.list({ archived, includeHidden: true, offset, limit: 100, signal });
            for (const thread of page) {
              if (thread.updatedAt < Date.now() - 5 * WEEK_MS) continue;
              if (thread.status === "active" || scanned.get(thread.id) !== thread.updatedAt) threads.set(thread.id, thread);
            }
            if (page.length < 100) break;
          }
        }
        const pending = threads.values();
        await Promise.all(Array.from({ length: 4 }, async () => {
          for (const thread of pending) {
            if (signal.aborted) break;
            try {
              await importThread(thread, signal);
            } catch (error) {
              if (signal.aborted) break;
              syncErrors++;
              bb.log.warn(`Could not import token usage for ${thread.id}: ${String(error)}`);
            }
          }
        }));
        if (signal.aborted) return;
        syncedAt = Date.now();
        await sleep(60_000, undefined, { signal }).catch(() => {});
      }
    },
  });

  let current: z.infer<typeof snapshot>[] = [];
  const saveQuota = db.prepare(`
    INSERT INTO quotas (account, resource, windowId, host, used, end, observed, provider)
    VALUES (@account, @resource, @windowId, @host, @used, @end, @observed, @provider)
    ON CONFLICT DO UPDATE SET host = excluded.host, used = excluded.used, observed = excluded.observed
    WHERE excluded.observed >= quotas.observed
  `);
  const listMethod = "provider-usage.v1.listResources";
  bb.background.service("quota-sampling", {
    async start(signal) {
      while (!signal.aborted) {
        try {
          const sources = await bb.sdk.plugins.experimental_discoverRpc({ method: listMethod, signal });
          const samples = await Promise.all(sources.map(async ({ pluginId }) => {
            try {
              const { resources } = await bb.sdk.plugins.callRpc({
                pluginId, method: listMethod, input: {}, outputSchema: resourcesSchema,
              });
              return (await Promise.allSettled(resources.map(async (resource) => {
                if (signal.aborted) return [];
                const { usage, observedAt } = await bb.sdk.plugins.callRpc({
                  pluginId, method: "provider-usage.v1.getResource",
                  input: { resourceId: resource.id, refresh: false }, outputSchema: quotaSchema,
                });
                if (signal.aborted || usage.status !== "ok" || observedAt === null) return [];
                const active: z.infer<typeof snapshot>[] = [];
                for (const window of usage.windows ?? []) {
                  const end = Date.parse(window.resetsAt ?? "");
                  if (window.kind !== "weekly" || window.model || !Number.isFinite(end)) continue;
                  const row = {
                    provider: resource.providerId,
                    resource: pluginId === "provider-codex" ? resource.id : JSON.stringify([pluginId, resource.id]),
                    windowId: window.id, host: resource.scope.hostName ?? resource.providerId,
                    used: window.usedPercent, end, observed: observedAt,
                  };
                  saveQuota.run({ ...row, account: resource.accountKey ?? "" });
                  if (end > Date.now()) active.push(row);
                }
                return active;
              }))).flatMap((result) => result.status === "fulfilled" ? result.value : []);
            } catch (error) {
              if (!signal.aborted) bb.log.warn(`Could not list quota resources for ${pluginId}: ${String(error)}`);
              return [];
            }
          }));
          if (!signal.aborted) current = samples.flat();
        } catch (error) {
          current = [];
          if (!signal.aborted) bb.log.warn(`Could not discover quota sources: ${String(error)}`);
        }
        await sleep(5 * 60_000, undefined, { signal }).catch(() => {});
      }
    },
  });

  const projectUsage = db.prepare<[number, number, string | null, string | null], z.infer<typeof counters> & { id: string }>(`
    SELECT chats.project AS id, ${sums} FROM events JOIN chats ON chats.id = events.thread
    WHERE at >= ? AND at < ? AND (? IS NULL OR chats.provider = ?) GROUP BY chats.project ORDER BY tokens DESC, id
  `);
  const chatUsage = db.prepare<[number, number, string, string | null, string | null, number],
    z.infer<typeof counters> & { id: string; title: string; provider: string }>(`
    SELECT chats.id, chats.title, chats.provider, ${sums} FROM events JOIN chats ON chats.id = events.thread
    WHERE at >= ? AND at < ? AND chats.project = ? AND (? IS NULL OR chats.provider = ?) GROUP BY chats.id
    ORDER BY tokens DESC, chats.id LIMIT 50 OFFSET ?
  `);
  const snapshots = db.prepare<[number], z.infer<typeof snapshot>>(`
    SELECT provider, resource, windowId, host, used, end, observed FROM quotas
    WHERE end > ? ORDER BY end DESC, observed DESC
  `);
  bb.rpc.register(rpcContract, {
    windows: async () => {
      const catalog = await bb.sdk.providers.catalog();
      const names = new Map(catalog.map(({ id, displayName }) => [id, displayName]));
      const recorded = db.prepare<[], { provider: string }>("SELECT DISTINCT provider FROM chats").all();
      const history = snapshots.all(Date.now() - 5 * WEEK_MS);
      for (const { provider } of [...recorded, ...history]) {
        if (!names.has(provider)) names.set(provider, provider);
      }
      const seen = new Set<string>();
      return {
        providers: Array.from(names, ([id, title]) => ({ id, title })).sort((a, b) => a.title.localeCompare(b.title)),
        snapshots: history.filter((row) => {
          const key = JSON.stringify([row.provider, row.resource, row.windowId, row.end]);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }),
        current: current.filter((row) => row.end > Date.now()),
      };
    },
    report: async ({ start, end, provider }) => {
      const usage = projectUsage.all(start, end, provider, provider);
      const totals = usage.reduce((sum, row) => ({
        input: sum.input + row.input, cached: sum.cached + row.cached,
        output: sum.output + row.output, tokens: sum.tokens + row.tokens,
      }), { input: 0, cached: 0, output: 0, tokens: 0 });
      const projects = new Map((await bb.sdk.projects.list({ includePersonal: true })).map(
        (project) => [project.id, project.name],
      ));
      return {
        totals, syncedAt, syncErrors,
        projects: usage.map((row) => ({ ...row, title: projects.get(row.id) ?? row.id })),
      };
    },
    chats: ({ range: { start, end }, provider, projectId, offset }) =>
      chatUsage.all(start, end, projectId, provider, provider, offset),
  });
}
