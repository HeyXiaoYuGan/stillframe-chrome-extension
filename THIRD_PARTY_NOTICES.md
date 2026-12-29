# Third-Party Notices

## Mediabunny

- Name: Mediabunny
- Bundled file: `vendor/mediabunny/mediabunny.min.mjs`
- Copyright: Vanilagy and contributors
- License: Mozilla Public License 2.0
- License file: `vendor/mediabunny/LICENSE.txt`
- Official source: https://github.com/Vanilagy/mediabunny
- Exact bundled version: 1.66.8
- Release: https://github.com/Vanilagy/mediabunny/releases/tag/v1.66.8
- npm archive: https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.8.tgz
- Archive integrity: `sha512-/1FZuI/nWLOxvDSNTyTh5dYaVenQvAzfBm3c+jkVCiaPeuR1rSoEKS5plM8l8cJxp2TLD3BhNNtYVp4lHkh4Og==`
- SHA-256 (`mediabunny.min.mjs`): `E3792BDB58F6EA8DE3D74A30B380057661A7621447A54DF21090A0B3C8DA8D8B`
- SHA-256 (`LICENSE.txt`, integrity reference): `3F3D9E0024B1921B067D6F7F88DEB4A60CBE7A78E76C64E3F1D7FC3B779B9D04`

### Version basis

The bundled module is an unmodified copy of `package/dist/bundles/mediabunny.min.mjs` from the npm release above. The license matches `package/LICENSE` byte for byte. The package version and archive integrity were verified before extracting the module.

StillFrame uses Mediabunny locally in the offscreen document to remux DASH and HLS into MP4 for direct and ZIP downloads. The in-page media helper also uses this bundled module. No external runtime download is required.

StillFrame's MIT license does not replace or alter Mediabunny's MPL-2.0 terms. When redistributing this repository or a packaged extension, retain the bundled minified module, its existing header, this notice, and `vendor/mediabunny/LICENSE.txt`.
