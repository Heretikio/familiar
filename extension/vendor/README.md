# extension/vendor

Third-party builds used by the session audit feature (`extension/audit/`).
They are copied unchanged from the npm registry tarballs; only the file
extension was renamed from `.cjs` to `.js` so Chrome serves them as scripts.

| File here | npm package | File in the tarball | SHA-256 |
|---|---|---|---|
| `rrweb.umd.min.js` | `rrweb@2.1.1` | `package/dist/rrweb.umd.min.cjs` | `26dcba7afcf8b8ab08281acbb788b55c64103a511004769ba03539ee16cd2ecc` |
| `rrweb.min.css` | `rrweb@2.1.1` | `package/dist/style.min.css` | `334d222824ebab92111f7db3231829847443a86ae26326cf4f68d5c5fdee40f9` |
| `rrweb-player.umd.min.js` | `rrweb-player@2.1.1` | `package/dist/rrweb-player.umd.min.cjs` | `d522d74c6dd2feca98be9f4c52ed961fb49d9bff175725cadf0cc49e94fa70d6` |
| `rrweb-player.min.css` | `rrweb-player@2.1.1` | `package/dist/style.min.css` | `ce5e96298e20e7262e317ef8d51aacd8e75cd14cfa66aaff43ceecbb7a3e132a` |

Licence: both packages declare `"license": "MIT"`. The npm tarballs ship no
licence file, so `LICENSE-rrweb` holds the MIT licence text from the
rrweb-io/rrweb repository (identical at the `rrweb@2.1.1` tag and on master).
The bundles also embed small pieces with their own permissive notices (tslib,
PostCSS) as produced by the upstream npm build.

To refresh:

```sh
npm pack rrweb@2.1.1 rrweb-player@2.1.1
# unpack each tarball, copy the four dist files above under the names above
shasum -a 256 extension/vendor/*.js extension/vendor/*.css
```

Who uses what:

- `rrweb.umd.min.js` is injected on demand into a tab's isolated world by
  `extension/audit/index.js` (global `rrweb`, needs `rrweb.record`).
- `rrweb-player.umd.min.js` and `rrweb-player.min.css` are loaded by the
  options page's Audits pane (global `rrwebPlayer`, a namespace whose
  `default` is the player class). `extension/audit/viewer.js` loads them
  itself if the page did not.
- `rrweb.min.css` is not referenced by anything; it is kept for completeness.
