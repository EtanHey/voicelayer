# Shared tab-swipe behaviour: VoiceBar notch tabs and BrainBar tabs

Status: agreed 2026-11-27 by the VoiceLayer lead and the BrainBar UI lead. One behaviour, in both apps. BrainBar built the
shared view first (brainlayer PR #1896, `brain-bar/Sources/BrainBar/NewDesign/GlassTabPager.swift`). VoiceBar runs a
copy of it in `flow-bar/Sources/VoiceBarUI/GlassTabPager.swift`.

## Behaviour

1. **Live tracking.** During a trackpad sideways swipe, the selection pill and the content both follow the fingers 1:1.
   The pill's frame (x and width) interpolates linearly between the two neighbouring tab slots by swipe progress.
2. **Release.** One spring settles pill and content together. The target tab comes from position plus projected
   velocity. The pill ends at the destination slot's resting size; it never stays stretched.
3. **Click.** A click on a tab moves pill and content together with the same spring, from their current presented
   position. The title never jumps while the content slides separately. Long press and drag use the same path.
4. **No layout shift.** Label slots have fixed widths for the whole control. Each slot is measured at its selected
   weight, so selection never changes a width. The pill is an overlay view; selection never re-lays out labels.
   The window/container height never changes on a frame where progress is fractional. Either hold one height across
   the transition and resize only after the settle, or drive the resize from the same spring. (BrainBar's QA found its
   layout shift came from the window resizing to each page's content right after a swap.)
5. **Interruptible.** A gesture or click during a settle retargets from the current presented position, carrying
   the current velocity.
6. **Reduce Motion.** The content crossfades and the pill moves without overshoot. Nothing slides.

## Shared constants

- Spring: critically damped, response 0.30 s, damping fraction 1.0, initial velocity = gesture velocity at release
  (0 for a pointer click). Changed only by agreement of both leads, from measurements.
- One look, `GlassTabStyle.a8`, drawn by the bar in SwiftUI: a dark capsule track with a thin light rim, no
  dividers, and a lighter selected pill with a top-lit hairline, inset 2 pt. No AppKit bezel and no window glass, so
  nothing follows the window's key state, and rest, press, swipe, focus and a non-key window draw the same bar. The
  pill follows the page position through rest, pointer drag, swipe and settle, and swells to 1.03 on the shared spring
  while held. The five Settings segments fill the section-card width. The History control wraps its three category
  labels at the A8 metrics (11 pt labels in a 22 pt capsule).

## Acceptance (both apps, on mains and on battery)

- 120 fps screen recording of: a slow swipe across all tabs, a fast swipe, a click on a far tab, a click during a
  settle.
- No frame in which the pill or the content moves more than one third of a tab width from the previous frame.
- No non-moving element (labels, header, window frame) changes size or position in any frame.
- The pill rests at the destination slot's exact frame within 0.5 s of release or click.
- Tests pin rules 1 to 3 (progress to pill frame mapping; release target choice; click uses the same spring path).
- Report recorder cadence (repeated frames, pts gaps) so recorder drops are not blamed on the app.
- BrainBar's measured limits are the targets: pill moves at most 21.5 pt per frame, rest within 477 ms, first motion
  2 to 3 frames after the slop.

## Two lessons from BrainBar's 120 fps recording

1. Commit the selection to the app's state only at **rest**, never on the frame the spring starts. A publish on that
   frame rebuilt every view and froze 13 frames.
2. Keep **every page built and laid out**. Building a neighbour on the first swipe frame delayed its motion by about
   12 frames.

## In VoiceBar

Both notch tab rows use it: the History categories (Dictations / Ask / Narration, `NotchHistoryCategoryPanel`, in the
History drawer and on the Settings drawer's History tab) and the Settings drawer's tabs (`NotchSettingsDrawer`).

- `GlassTabPager` holds the presented progress, the velocity and the spring. Each view keeps it in `@State` without
  observing it. Only the bar and the `NotchTabPage` wrappers observe it, so a frame of motion re-runs an offset, never
  a page or a row. `GlassTabPagerClock` ticks it from the display while a settle runs. AppKit sends the first
  horizontal mouse-drag event directly to the same pager, so a held selection starts moving on that event.
  The pill keeps the pointer's original grab offset. A release with under 3 pt of horizontal travel is a click.
  An upward drawer pull returns the pill to the tab captured at grab.
- `NotchTabGesture` feeds it from VoiceBar's scroll-event monitors with the existing axis lock
  (`NotchHistoryCategoryPager`). The axis is picked once in the first 6 pt, at 1.5 times more horizontal than
  vertical, so a vertical scroll never switches tab. The step that decides hands over the whole travel so far.
  Each event's own timestamp feeds the velocity.
- Release picks the tab at the presented position plus the projected velocity. A swipe can move one tab from
  the nearest visible tab at grab. A press-drag can land on any tab. The ends stop with a rubber band. A cancelled
  trackpad swipe or pill drag settles back on the selected tab captured at grab. A new History stream cancels an
  unfinished History swipe, and detaching the Settings scroll monitor cancels its active sideways swipe.
- Clicks, Left/Right (focus rules unchanged: only while the History list or selector has focus in the key panel) and
  VoiceOver go through `GlassTabPager.select`, the same spring. A click or an external Settings tab change
  during a swipe ends that swipe.
- The selection reaches the app (`archive.selectedScope`, `onSelectTab`) only at rest.
- Every Settings pane stays built and laid out side by side; panes slide with the pill. The History pane's archive
  panel reads the Ask and Narration archives only while its tab is the one shown, and takes no gestures, keys or focus
  while hidden. Only the foreground pane's controls are eligible for focus.
- Both rows use `NotchGlassTabBar` with the same page stride and motion. Each row centers the control at its
  assigned width. At rest the thumb has concentric corners and a 2 pt inset from the track. Each slot remains
  a VoiceOver button with its own tooltip. The History selector fits a line of text with padding and gives the
  rest of the space to the list. The Settings row retains its height for the icons.
- Both monitors leave gestures that start over a text field or a horizontal scroller with that control. Over the
  Settings History tab, the top row starts a Settings swipe. The inner selector or list normally swipes categories.
  A sideways scroll that starts outward from the settled first or last category moves the Settings pager when it has a
  neighbour in that direction. At a true end, the category row rubber-bands as it does in the standalone History
  drawer. A handed-off scroll stays with the Settings pager until lift, cancellation or a new tab selection. A vertical
  gesture stays with the list or form.
- Reduce Motion: the pages stay in place and cross-fade by the same progress; no velocity is carried in.

The VoiceBar copy's changes to BrainBar's file are listed at the top of `GlassTabPager.swift`. The spring is shared.
VoiceBar caps each spring update to one third of a tab, including after a missed display frame. At 120 Hz it
snaps the final subpixel tail within 0.5 s for a four-slot Settings click that starts at rest or half a tab beyond an end.
