# Agent Plugins

Plugins that follow the [Agent Plugins Specification v1.0.0](https://github.com/agentplugins/agent-plugins-spec), a minimal standard for packaging agent extensions (skills and MCP servers) into distributable plugins that work across clients.

## Plugins

| Plugin | Description |
| --- | --- |
| [x-search](plugins/x-search/) | Read-only search and reading of X (Twitter) via the official v2 API |

Each plugin is a self-contained directory under `plugins/` with a `plugin.json` manifest at its root. See the plugin's README for setup instructions.

## License

MIT
