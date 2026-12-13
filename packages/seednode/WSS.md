# Seednode secure WebSocket (wss)

A page served over https can only open `wss://`. Plain `ws://` works for local tests and dev only. **Production must set `tls`.**

Config (paths are relative to the config file; both PEM files are read once at start):

```json
{
  "network": { "listenAddrs": ["/ip4/0.0.0.0/tcp/4101/tls/ws"] },
  "tls": { "certPath": "./fullchain.pem", "keyPath": "./privkey.pem" },
  "announceHost": "seed.example.com"
}
```

- `network.listenAddrs` must hold a `/tls/ws` address when `tls` is set, and `tls` is required when it does (a start error says which is missing). Use a fixed port.
- `announceHost` is the DNS name in the certificate. `seed.addrs` then lists `/dns4/<announceHost>/tcp/<port>/tls/ws/p2p/<seednode id>`. Give that address to Hubs and browsers.
- A missing or unreadable file, or a key that does not match the certificate, stops the start with `SeednodeTlsError`. File contents are never logged.
- The certificate is not reloaded: restart the Seednode after renewing it.
- Browser nodes need no flag: `createBrowserNode` dials the `/dns4/.../tls/ws` address with its default gater.

Later option (not built): libp2p AutoTLS, which gets a certificate for a `*.libp2p.direct` name automatically.