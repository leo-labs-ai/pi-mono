# @valkyriweb/pi-tui

This package's release notes are split:

- **Fork-specific notes** (the canonical source) live in the repo-root
  [`FORK-CHANGELOG.md`](../../FORK-CHANGELOG.md).
- **Upstream history** (earendil-works/pi-mono, Keep-a-Changelog format) is
  archived in [`CHANGELOG.upstream.md`](./CHANGELOG.upstream.md).

## Unreleased

- Fix: a height-only terminal resize keeps the reader's scroll position instead of clearing and replaying the transcript. When the terminal grows taller than the transcript, the renderer redraws so the screen and cursor stay aligned ([#624](https://github.com/leo-labs-ai/pi-mono/issues/624)).

- Regular-screen hosts can read the last visible rows and query whether the terminal supports interactive output. ([#710](https://github.com/leo-labs-ai/pi-mono/issues/710)).

- `TuiAltScreen`: new `tui.altScreen.copy` binding (default `super+c`) copies the active fullscreen selection. Fullscreen mouse tracking makes the selection application-owned, so terminals such as Rex that forward Cmd+C as a Kitty `super+c` key had nothing to copy (leo-labs-ai/pi-mono#656). The key passes through when no selection is active.
- `Editor.setHighlighter()`: style spans of the editor's own text in place. The highlighter maps the current text to `{ start, end, style }` ranges and the layout pass renders those runs through `style`, so a host can show that a token was recognized while it is being typed. Ranges apply after `onLayoutLines`, leaving subclass layout overrides intact, and the grapheme under the cursor is carved out of any span so the reverse-video cursor stays visible. `LayoutLine` gained `startIndex`, the absolute document offset of the line (including word-wrapped continuation chunks), so highlighters work in document coordinates. Ranges address the plain document text, so a line that `onLayoutLines` rewrote (a subclass injecting its own ANSI) keeps the subclass's rendering and is not spliced at a stale offset.

- Differential rendering: stop clearing the terminal's scrollback when a line above the viewport changes. Off-screen-only changes now paint nothing, changes spanning the viewport boundary repaint only the visible remainder, and shrinking content takes the full redraw only for a deep shrink, more than one trailing blank row, inline images, explicit `clearOnShrink`, or resize. A small off-screen shrink that leaves the viewport filled or with one trailing blank row repaints changed visible rows in place and preserves scrollback (leo-labs-ai/pi-mono#625). Background agents mutating status rows above the fold used to nuke scrollback and snap the terminal to the bottom several times a minute.

- StdinBuffer: treat an unbracketed multi-line stdin chunk (no escape sequences, content spanning multiple lines) as a single paste event. Prevents terminals/muxes that strip bracketed-paste markers (e.g. tmux `-CC` control-mode clients) from shredding a paste into one submitted message per line. Single-line chunks with a trailing newline still submit, so programmatic text-plus-Enter automation is unaffected.

- Memory: bound the OSC 11 background-color pending-query backlog. Timed-out queries are still consumed if the terminal answers late, but on a terminal that never answers the backlog (and its reply counter) no longer grows without limit.

- Add an optional `captureInput?: boolean` component hint so higher-level pane hosts can keep focus on an existing editor/input surface for display-only components.

- Clamp overwide non-image render lines at the TUI boundary instead of crashing the interactive session with `Rendered line ... exceeds terminal width`.

This file is fork-owned (`.gitattributes` `merge=ours`) so upstream syncs no
longer append their full changelog here.
