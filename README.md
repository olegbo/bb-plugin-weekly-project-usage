# Weekly Project Usage

A bb panel for weekly provider quotas and BB project usage. The interface is in Russian.

## Install locally

```sh
npm ci
npm run check
bb plugin build
bb plugin install .
```

Open **Токены по проектам** in the sidebar. Choose a provider or select **Все провайдеры** for a seven-day total. Quotas are shown separately for each subscription that reports a weekly window. The selector includes the BB provider catalog, even when a provider has no recorded token events. The usage importer runs once a minute and imports retained events from provider chats updated in the last five weeks. Quota is sampled from bb every five minutes. The refresh button reads the most recent imported data.

Project shares divide each project's recorded tokens by the table total. Cached input is included in input. The account used for each chat is unknown to this plugin, so the table covers the selected provider across the bb instance. Usage outside tracked BB chats, expired events, and events a provider never recorded are absent. The latest saved sample for a completed window may precede its reset.

The plugin stores token counts, chat names, project identifiers and quota samples in its bb SQLite database. It uses no external API credentials.
