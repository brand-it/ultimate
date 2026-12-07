Lets agents search the web with a self-hosted SearXNG instance through the `web_search` tool.

Point it at your SearXNG with the `web-search` setting (user or project settings):

```json
{
  "web-search": { "baseUrl": "http://192.168.50.123:8080" }
}
```

It is read at call time, so changes apply without a restart; the project's `.ultimate/settings.json` wins over `~/.ultimate/settings.json` when the key is present. The tool assumes no auth — a plain LAN endpoint, no credentials.

Note: the built-in `parallel` extension (default off) also defines a `web_search` tool. Two built-ins cannot share a tool name, so do not enable both — if you want Parallel's search, disable `web-search`.
