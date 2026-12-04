# Shared tab-swipe behaviour: VoiceBar notch tabs and BrainBar tabs

Status: agreed 2026-11-27 by the VoiceLayer lead and the BrainBar UI lead. One behaviour, in both apps. BrainBar built the
shared view first (brainlayer PR #1896, `brain-bar/Sources/BrainBar/NewDesign/GlassTabPager.swift`). VoiceBar runs a
copy of it in `flow-bar/Sources/VoiceBarUI/GlassTabPager.swift`.

## Behaviour

1. **Live tracking.** The pages follow the trackpad 1:1. The system highlights the adjacent tab at halfway on
   the way out and uses a return threshold to avoid flipping back and forth near the boundary.
2. **Release.** Position plus projected velocity picks a target. The spring settles the pages there.
3. **Click.** The system highlights the target and the spring moves the pages from the presented position.
   A notch press-drag tracks from its grab offset.
4. **No layout shift.** AppKit sizes the segments to their labels. The window or drawer holds its height while
   two pages are visible.
5. **Interruptible.** A gesture or click during a settle retargets from the current presented position.
6. **Reduce Motion.** The pages cross-fade in place.

## Shared constants

- Spring: critically damped, response 0.30 s, damping fraction 1.0, initial velocity = gesture velocity at release
  (0 for a pointer click). Changed only by agreement of both leads, from measurements.
- VoiceBar uses the system segmented control from BrainLayer #1950 for both notch strips and the Settings window’s
  History scope. The system paints the track, text and whole-segment selection. The highlight changes at halfway on
  an outward swipe and uses a 0.1-tab return threshold. Page offsets still follow the fingers continuously, and the
  notch commits the new scope at rest. The Settings window has no page strip and commits on the native click or arrow
  key action.

## Acceptance (both apps, on mains and on battery)

- 120 fps screen recording of: a slow swipe across all tabs, a fast swipe, a click on a far tab, a click during a
  settle.
- During a settle, no frame moves the pages more than a third of a tab width.
- No non-moving element (labels, header, window frame) changes size or position in any frame.
- The pages reach their exact resting offset within 0.5 s of release or click.
- Tests pin the highlight threshold, release target and click spring.
- Report recorder cadence (repeated frames, pts gaps) so recorder drops are not blamed on the app.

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
  horizontal mouse-drag event directly to the same pager, keeping the pointer's original grab offset. A release with under 3 pt of horizontal travel is a click.
  An upward drawer pull returns the selection to the tab captured at grab.
- `NotchTabGesture` feeds it from VoiceBar's scroll-event monitors with the existing axis lock
  (`NotchHistoryCategoryPager`). The axis is picked once in the first 6 pt, at 1.5 times more horizontal than
  vertical, so a vertical scroll never switches tab. The step that decides hands over the whole travel so far.
  Each event's own timestamp feeds the velocity.
- Release picks the tab at the presented position plus the projected velocity. A swipe can move one tab from
  the nearest visible tab at grab. A press-drag can land on any tab. The ends stop with a rubber band. A cancelled
  trackpad swipe or press-drag settles back on the selected tab captured at grab. A new History stream cancels an
  unfinished History swipe, and detaching the Settings scroll monitor cancels its active sideways swipe.
- Clicks, Left/Right (focus rules unchanged: only while the History list or selector has focus in the key panel) and
  VoiceOver go through `GlassTabPager.select`, the same spring. A click or an external Settings tab change
  during a swipe ends that swipe.
- The selection reaches the app (`archive.selectedScope`, `onSelectTab`) only at rest.
- Every Settings pane stays built and laid out side by side; panes slide with pager progress. The History pane's archive
  panel reads the Ask and Narration archives only while its tab is the one shown, and takes no gestures, keys or focus
  while hidden. Only the foreground pane's controls are eligible for focus.
- Both rows use `NotchGlassTabBar` with the same page stride and motion. Each row centers the control at its
  assigned width. AppKit owns the track and selection. Each slot remains a VoiceOver button with its own tooltip.
  The Settings tab row stays 46 pt, and the History selector plus gap stays 32 pt.
- Both monitors leave gestures that start over a text field or a horizontal scroller with that control. Over the
  Settings History tab, the top row starts a Settings swipe. The inner selector or list normally swipes categories.
  A sideways scroll that starts outward from the settled first or last category moves the Settings pager when it has a
  neighbour in that direction. At a true end, the category row rubber-bands as it does in the standalone History
  drawer. A handed-off scroll stays with the Settings pager until lift, cancellation or a new tab selection. A vertical
  gesture stays with the list or form.
- Reduce Motion: the pages stay in place and cross-fade by the same progress; no velocity is carried in.

The VoiceBar copy's changes to BrainBar's file are listed at the top of `GlassTabPager.swift`. VoiceBar keeps its pager, spring bounded-step behavior, and settle deadline.
VoiceBar caps each spring update to one third of a tab, including after a missed display frame. At 120 Hz it
snaps the final subpixel tail within 0.5 s for a four-slot Settings click that starts at rest or half a tab beyond an end.
