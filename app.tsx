import { useEffect, useState } from "react";
import { definePluginApp, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { WEEK_MS } from "./usage";
import "./app.css";

const metrics = [
  { id: "input", label: "Входные" },
  { id: "cached", label: "Из кэша" },
  { id: "output", label: "Выходные" },
  { id: "tokens", label: "Всего" },
  { id: "share", label: "Доля" },
] as const;
const columns = [{ id: "title", label: "Проект" }, ...metrics] as const;
type Column = typeof columns[number]["id"];
type Direction = "ascending" | "descending";

const projectNames = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
const numbers = new Intl.NumberFormat("ru");
const percentages = new Intl.NumberFormat("ru", { style: "percent", maximumFractionDigits: 1 });
const time = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });
const date = (ms: number) => time.format(ms);
const weekdays = new Intl.DateTimeFormat("ru", { weekday: "long" });
const resetDate = (ms: number) => `${weekdays.format(ms)}, ${date(ms)}`;
function MetricCells({ values, total }: {
  values: { input: number; cached: number; output: number; tokens: number };
  total: number;
}) {
  return metrics.map(({ id, label }) => {
    const value = id === "share" ? percentages.format(values.tokens / total) : numbers.format(values[id]);
    return <td key={id} role="cell" data-metric={id}>
      <span className="wpu-metric-label">{label}</span>
      <span>{value}</span>
    </td>;
  });
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
// Calling the typed RPC in a small function preserves the method-specific result.
const getWindows = (rpc: Rpc) => rpc.call("windows");
const getReport = (rpc: Rpc, start: number, end: number, provider: string | null) =>
  rpc.call("report", { start, end, provider });
const getChats = (rpc: Rpc, start: number, end: number, projectId: string, offset: number, provider: string | null) =>
  rpc.call("chats", { range: { start, end }, projectId, offset, provider });
type Quota = Awaited<ReturnType<typeof getWindows>>["snapshots"][number];
const key = (row: Quota) => JSON.stringify([row.provider, row.resource, row.windowId, row.end]);

function Chats({ start, end, projectId, provider, names }: {
  start: number; end: number; projectId: string; provider: string | null; names: Map<string, string>;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const nav = useBbNavigate();
  const [rows, setRows] = useState<Awaited<ReturnType<typeof getChats>>>([]);
  const [offset, setOffset] = useState(0);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let current = true;
    void getChats(rpc, start, end, projectId, offset, provider).then((page) => {
      if (!current) return;
      setRows((previous) => offset ? [...previous, ...page] : page);
      setMore(page.length === 50);
      setLoading(false);
    }, (error: unknown) => {
      if (!current) return;
      setError(errorText(error));
      setLoading(false);
    });
    return () => { current = false; };
  }, [rpc, start, end, projectId, offset, provider]);
  return <div className="wpu-chats">
    <ul>{rows.map((row) => <li key={row.id}>
      <div>
        <a href={nav.experimental_threadHref(row.id)}>{row.title}</a>
        {provider === null && <div className="wpu-muted">{names.get(row.provider) ?? row.provider}</div>}
      </div>
      <span>{numbers.format(row.tokens)}</span>
    </li>)}</ul>
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">Загрузка чатов…</p>}
    {more && !loading && !error && <button type="button" onClick={() => {
      setLoading(true);
      setOffset(rows.length);
    }}>Показать ещё</button>}
  </div>;
}

function Dashboard() {
  const rpc = useRpc<typeof rpcContract>();
  const [windows, setWindows] = useState<Awaited<ReturnType<typeof getWindows>>>();
  const [provider, setProvider] = useState<string | null>("codex");
  const [loaded, setLoaded] = useState<{ provider: string | null; start: number; end: number; result: Awaited<ReturnType<typeof getReport>> }>();
  const [selected, setSelected] = useState("");
  const [expanded, setExpanded] = useState("");
  const [sort, setSort] = useState<{ column: Column; direction: Direction }>({
    column: "tokens",
    direction: "descending",
  });
  const [error, setError] = useState<string>();
  const [windowsError, setWindowsError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(Date.now);
  const fallbackEnd = Math.ceil(now / 60_000) * 60_000;
  const names = new Map(windows?.providers.map(({ id, title }) => [id, title]));
  const snapshots = windows?.snapshots.filter((row) => row.provider === provider) ?? [];
  const current = windows?.current.filter((row) => row.end > now) ?? [];
  const quota = snapshots.find((row) => key(row) === selected) ??
    current.find((row) => row.provider === provider) ?? snapshots.find((row) => row.end > now);
  const end = quota?.end ?? fallbackEnd;
  const prior = snapshots.find((row) => row.resource === quota?.resource &&
    row.windowId === quota?.windowId && row.end < end && Math.abs(end - row.end - WEEK_MS) < 86_400_000);
  const start = prior?.end ?? end - WEEK_MS;
  const past = quota && quota.end <= now;
  const report = loaded?.start === start && loaded.end === end && loaded.provider === provider
    ? loaded.result : undefined;
  const sortedProjects = report?.projects.slice().sort((left, right) => {
    const { column, direction } = sort;
    // Shares use the same denominator throughout the table.
    const metric = column === "share" ? "tokens" : column;
    const comparison = metric === "title"
      ? projectNames.compare(left.title, right.title)
      : left[metric] - right[metric];
    return (direction === "ascending" ? comparison : -comparison) || left.id.localeCompare(right.id);
  });

  function sortBy(column: Column) {
    setSort((previous) => ({
      column,
      direction: previous.column === column
        ? (previous.direction === "ascending" ? "descending" : "ascending")
        : (column === "title" ? "ascending" : "descending"),
    }));
  }

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
      setRefresh((value) => value + 1);
    }, 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    let current = true;
    void getWindows(rpc).then((result) => {
      if (current) { setWindows(result); setWindowsError(undefined); }
    }, (error: unknown) => { if (current) setWindowsError(errorText(error)); });
    return () => { current = false; };
  }, [rpc, refresh]);
  useEffect(() => {
    let current = true;
    void getReport(rpc, start, end, provider).then((result) => {
      if (!current) return;
      setLoaded({ start, end, provider, result });
      setError(undefined);
    }, (error: unknown) => { if (current) setError(errorText(error)); }).finally(() => {
      if (current) setRefreshing(false);
    });
    return () => { current = false; };
  }, [rpc, start, end, provider, refresh]);
  return <main className="wpu-root"><div className="wpu-content">
    <header className="wpu-header wpu-page-header">
      <h1>Токены по проектам</h1>
      <label>Провайдер{" "}
        <select value={provider ?? ""} onChange={(event) => {
          setProvider(event.target.value || null);
          setSelected("");
          setExpanded("");
        }}>
          <option value="">Все провайдеры</option>
          {(windows?.providers ?? [{ id: "codex", title: "Codex" }]).map(({ id, title }) =>
            <option key={id} value={id}>{title}</option>)}
        </select>
      </label>
      <button type="button" className="wpu-control wpu-refresh" aria-label="Обновить отчёт" title="Обновить отчёт"
        aria-busy={refreshing} onClick={() => {
          setRefreshing(true);
          setNow(Date.now());
          setRefresh((value) => value + 1);
        }}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20.2 9a8.75 8.75 0 1 0 .1 5.6M20.2 4.5V9h-4.5" />
        </svg>
      </button>
    </header>
    <section className="wpu-card" aria-label="Недельные квоты">
      <div className="wpu-header wpu-quota-header">
        <h2>{provider === null ? "Недельные квоты" : `Недельная квота · ${names.get(provider) ?? provider}`}</h2>
        {snapshots.length > 0 && <select aria-label="Окно подписки" value={selected} onChange={(event) => {
          setSelected(event.target.value);
          setExpanded("");
          setRefresh((value) => value + 1);
        }}>
          <option value="">Текущее окно</option>
          {snapshots.map((row) => <option key={key(row)} value={key(row)}>
            {row.host} · сброс {resetDate(row.end)}
          </option>)}
        </select>}
      </div>
      {windowsError && <p role="alert">Ошибка загрузки провайдеров и квот. {windowsError}</p>}
      {provider === null && windows && <p>Таблица охватывает последние 7 дней. Квоты показаны отдельно по подпискам.</p>}
      {provider === null && current.length > 0 && <ul>{current.map((row) => <li key={key(row)}>
        {names.get(row.provider) ?? row.provider} · {row.host} · {percentages.format(row.used / 100)} израсходовано · сброс {resetDate(row.end)}
      </li>)}</ul>}
      {quota ? <>
        <p className="wpu-quota"><strong>{percentages.format(quota.used / 100)}</strong> израсходовано
          <span> · {percentages.format(Math.max(0, 100 - quota.used) / 100)} осталось</span>
        </p>
        <progress aria-label="Израсходовано недельной квоты" max={100} value={Math.min(100, Math.max(0, quota.used))} />
        <p className="wpu-muted wpu-quota-meta">
          <span>{quota.host}</span><span>Сброс {resetDate(quota.end)}</span><span>Замер {date(quota.observed)}</span>
        </p>
        {past && <p className="wpu-muted">Последний сохранённый замер за завершившееся окно.</p>}
        {!past && !current.some((row) => key(row) === key(quota)) && <p role="status">Актуальная квота недоступна. Показан сохранённый замер.</p>}
      </> : (!windows || provider !== null || current.length === 0) &&
        <p>{windows ? "Недельная квота недоступна. Ниже показаны данные за последние 7 дней." : "Загрузка квоты…"}</p>}
    </section>
    <section aria-label="Токены проектов">
      <h2>Расход по проектам</h2>
      <p className="wpu-muted">{date(start)} — {date(Math.min(now, end))}
        {quota && !prior && " · начало окна рассчитано по дате сброса"}
      </p>
      <p className="wpu-muted">Учтены доступные события bb. Аккаунт запусков неизвестен. Доля считается от токенов в таблице.</p>
      {error && <p role="alert">Ошибка обновления. {error}</p>}
      {!report || report.syncedAt === null ? <p role="status">Импорт истории чатов…</p> : <>
        <p className="wpu-muted">Обновлено {date(report.syncedAt)}
          {report.syncErrors > 0 && ` · чатов с ошибкой импорта: ${report.syncErrors}`}
        </p>
        {!report.projects.length ? <p>За этот период нет записей о токенах.</p> :
          <>
          <div className="wpu-mobile-sort">
            <label>Сортировка
              <select value={sort.column} onChange={(event) => {
                const column = columns.find(({ id }) => id === event.target.value);
                if (column) sortBy(column.id);
              }}>
                {columns.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
            <button type="button" className="wpu-control" onClick={() => sortBy(sort.column)} aria-label={
              sort.direction === "ascending" ? "Сортировать по убыванию" : "Сортировать по возрастанию"
            }>{sort.direction === "ascending" ? "↑ По возрастанию" : "↓ По убыванию"}</button>
          </div>
          <div className="wpu-table"><table role="table" aria-label="Расход токенов по проектам">
            <thead role="rowgroup"><tr role="row">{columns.map(({ id, label }) => {
              const direction = sort.column === id ? sort.direction : undefined;
              return <th key={id} role="columnheader" scope="col" aria-sort={direction}>
                <button type="button" className="wpu-sort" onClick={() => sortBy(id)}>
                  {label}<span aria-hidden="true">{direction === "ascending" ? "↑" : direction === "descending" ? "↓" : "↕︎"}</span>
                </button>
              </th>;
            })}</tr></thead>
            {sortedProjects?.map((row) => <tbody key={row.id} role="rowgroup">
              <tr role="row" className="wpu-project-row">
                <th scope="row" role="rowheader"><button type="button" aria-expanded={expanded === row.id}
                  onClick={() => setExpanded(expanded === row.id ? "" : row.id)}>{row.title}</button></th>
                <MetricCells values={row} total={report.totals.tokens} />
              </tr>
              {expanded === row.id && <tr role="row" className="wpu-expanded"><td role="cell" colSpan={6}>
                <Chats key={JSON.stringify([start, end, provider, row.id])} {...{ start, end, provider, names }} projectId={row.id} />
              </td></tr>}
            </tbody>)}
            <tfoot role="rowgroup"><tr role="row" className="wpu-project-row">
              <th scope="row" role="rowheader">Итого</th>
              <MetricCells values={report.totals} total={report.totals.tokens} />
            </tr></tfoot>
          </table></div></>}
      </>}
    </section>
  </div></main>;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "project-usage", path: "project-usage", title: "Токены по проектам",
    icon: "ChartColumn", component: Dashboard,
  });
});
