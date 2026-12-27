# Version Update

To make a version change effective across the whole project, update these source files:

1. `package.json`
	Update the `version` field.

2. `src/manifest.json`
	Update the extension `version` field.

3. `src/content/inject.js`
	Update the version shared by `window.neuraiWallet` and the ready event.

The popup footer and the About view read the version directly from the manifest.

After changing these files, rebuild the project so the generated `dist/` files pick up the new version.