# Github PR to Slack Message

A browser extension that copies GitHub pull requests as Slack-formatted messages.

- **Single PR:** a copy button in the PR header copies the repo, the PR title and link, and the description quoted underneath.
- **Stacked PRs:** a copy button in the stack overlay copies every PR in the stack under one repo header.

Click the extension's toolbar icon to choose whether the description is included and how many lines of it to keep.

## Install (unpacked)

**Chrome / Edge**

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `src/` folder.
3. After pulling changes, click the reload icon on the extension card and refresh any open GitHub tabs.

**Firefox**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `src/manifest.json`.

## Pack

```sh
npm run pack
```

This zips the contents of `src/` into `pr-slack-extension.zip` at the repo root, ready to upload to the Chrome Web Store or Firefox Add-ons. The zip is git-ignored.

## Releasing a new version

1. Bump `"version"` in `src/manifest.json`. The stores reject an upload whose version isn't higher than the last one.
2. Run `npm run pack`.
3. Upload `pr-slack-extension.zip` to the store dashboard.

`version` in `package.json` isn't used by the extension.
