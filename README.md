# Inline Review

Open a file in a trusted Git workspace to see changes against the **index** directly in the regular editor. Within matching modified lines, deleted text appears with a red background and strikethrough alongside green additions. Whole deleted lines appear above the changed block, and newly added lines get a green background. Editing updates the marks, and staging a change clears its mark without waiting for a commit. Turn off `inlineReview.liveHighlight` to hide these decorations.

Showing previous lines requires VS Code's experimental `editorInsets` API. Run **Preferences: Configure Runtime Arguments**, add `"enable-proposed-api": ["local-tools.inline-review"]` to `argv.json` (or add the ID to the existing array), and quit and restart VS Code. Without this API, green highlights still appear. Large deleted blocks show up to 30 previous lines and a count of the rest.

Theme overrides under `workbench.colorCustomizations`: `inlineReview.insertedLineBackground`, `inlineReview.insertedTextBackground`, `inlineReview.deletedTextBackground`, and `inlineReview.deletedTextEmphasis`.

## Optional review sessions

Review saved edits from a terminal agent in one stacked editor tab. Removed lines appear above added lines, and **Accept / Reject** appears above each change, inspired by [Antigravity's editor review](https://antigravity.google/docs/ide/review-changes-editor/).

1. Open a trusted local workspace in VS Code.
2. Run **Inline Review: Start Session** in the Command Palette (or click **Start Review** in the status bar). Wait for the confirmation before running the agent.
3. Run OpenCode or another agent as usual. Review opens when saved changes first arrive. Use **Inline Review: Open Review** or the status bar to return to it. Use **Refresh** if filesystem events are delayed.
4. Select a file from the right-hand list. Use **✓ Accept / × Reject** above a block, or the file-wide and session-wide buttons. In the review tab, focus a change for **Alt+Enter** or **Alt+Shift+Enter** (Option on macOS).

**Accept** keeps the saved change and advances the review baseline. It does not stage or commit. **Reject** restores the baseline for the chosen change, moves newly created files to the trash, or restores deleted files whose parent directories still exist. A stale or unsaved file is skipped. **End session** closes the review session without reverting pending edits.

The baseline is kept in memory for the current VS Code window. The review includes all saved edits after the baseline, including manual edits. Unsaved, pre-session, ignored, excluded, binary, and large files are not retroactively attributed to an agent. The review tab is a read-only rendering; **Open file** opens the regular editor for typing.

To view changes already saved before the session, open a tracked file and run **Inline Review: Review Current File vs HEAD**. This read-only view shows the difference between the last commit and the saved file, including staged and unstaged changes as they appear on disk.

## Develop locally

Install dependencies with `npm ci`, then run `npm test`. Use `F5` in VS Code to start the development host, or run `npm run test:ui` with Node.js 22 and a desktop session. Package with `npx @vscode/vsce package` (use a current Node.js runtime for `vsce`), then install with `code --install-extension inline-review-0.3.3.vsix`.
